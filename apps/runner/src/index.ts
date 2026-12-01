import { WorkerEntrypoint } from "cloudflare:workers";
import { ContainerProxy, getSandbox, isPlatformTransientError, Sandbox } from "@cloudflare/sandbox";
import {
  type ExecResult,
  formatSandboxTransientError,
  parseSandboxTransientError,
  type SandboxExecOptions,
  type SandboxService,
  type SandboxTarget,
  validateSandboxTarget,
} from "@repo/harness";

import {
  CHECKOUT_EGRESS_TTL_MS,
  type CheckoutEgressParams,
  type EgressPhase,
  handleOutboundRequest,
  INSTALL_EGRESS_TTL_MS,
  type InstallEgressParams,
  type LockedEgressParams,
  parseExtraAllowedHosts,
} from "./egress.js";
import {
  CONTAINER_STARTUP_BUFFER_MS,
  computeOuterTimeoutMs,
  extractTimedOutResult,
  resolveExecTimeoutMs,
  TIMEOUT_KILL_GRACE_SECONDS,
  wrapCommandWithTimeout,
} from "./timeout.js";

/** コンテナが無通信のまま放置された場合に自動スリープするまでの時間（最終安全ネット）。 */
export const SANDBOX_SLEEP_AFTER = "10m";

const LOGICAL_SANDBOX_ID_STORAGE_KEY = "review_sandbox:logical_sandbox_id";
const DESTROYED_STORAGE_KEY = "review_sandbox:destroyed";

// 外向き HTTP/HTTPS インターセプトのために Worker エントリから再エクスポート必須
export { ContainerProxy };

export interface RunnerEnv {
  readonly Sandbox: DurableObjectNamespace<ReviewSandbox>;
  /** install フェーズで既定レジストリ以外に追加許可する公開 FQDN（カンマ区切り）。 */
  readonly SANDBOX_EXTRA_ALLOWED_HOSTS?: string;
}

interface CheckoutAuthState {
  readonly tokenId: string;
  readonly repository: string;
  readonly authorization: string;
  readonly expiresAt: number;
}

interface TransientErrorLogContext {
  readonly operation: string;
  readonly sandboxId?: string | undefined;
  readonly logicalSandboxId?: string | undefined;
  /** `ReviewSandbox` DO 側で既にログ出力・正規化済みのエラーを二重ログしないためのフラグ。 */
  readonly skipAlreadyFormatted?: boolean | undefined;
}

function isAlreadyFormattedTransientError(error: unknown): boolean {
  return (
    error instanceof Error &&
    (error.name === "SandboxTransientError" || error.message.startsWith("[SANDBOX_TRANSIENT:"))
  );
}

function classifyTransientSandboxError(error: unknown, context: TransientErrorLogContext): unknown {
  if (context.skipAlreadyFormatted && isAlreadyFormattedTransientError(error)) {
    return error;
  }

  const parsed = parseSandboxTransientError(error);
  const info =
    parsed ??
    (isPlatformTransientError(error)
      ? ({ code: "PLATFORM_TRANSIENT", reason: "platform_transient" } as const)
      : null);
  if (info === null) {
    return error;
  }

  const rawMessage = error instanceof Error ? error.message : String(error);
  console.warn({
    event: "sandbox.transient_error",
    operation: context.operation,
    ...(context.sandboxId !== undefined ? { sandboxId: context.sandboxId } : {}),
    ...(context.logicalSandboxId !== undefined
      ? { logicalSandboxId: context.logicalSandboxId }
      : {}),
    code: info.code,
    reason: info.reason,
    ...(info.retryAfterMs !== undefined ? { retryAfterMs: info.retryAfterMs } : {}),
    error: rawMessage,
  });
  return formatSandboxTransientError(info, rawMessage);
}

/**
 * レビュー実行用の Sandbox サブクラス。
 * Container を持つ Durable Object なので、Worker エントリから re-export する。
 *
 * デフォルトで外向き通信を全遮断 (`enableInternet = false`, `interceptHttps = true`,
 * `outbound = locked`) とし、`checkout` / `install` の単一コマンド実行中のみ排他ロック＋TTL 付きで
 * 最小限の宛先を許可する。すべての外向き HTTP/HTTPS 通信は ContainerProxy 経由で監査ログへ記録される。
 */
export class ReviewSandbox extends Sandbox<RunnerEnv> {
  override enableInternet = false;
  override interceptHttps = true;
  override sleepAfter = SANDBOX_SLEEP_AFTER;

  /**
   * checkout 中のみ DO のオンメモリに一時保持する GitHub 認証ヘッダ。
   * Container.setOutboundHandler の params は DO KV に平文永続化されるため、
   * トークン本体は絶対に params やストレージに保存しない。
   */
  #checkoutAuth: CheckoutAuthState | null = null;
  #logicalSandboxId: string | undefined;
  #destroyed = false;

  #activeLockedOps = 0;
  #exclusiveActive = false;
  #egressPoisoned = false;
  #destroyEpoch = 0;
  readonly #exclusiveWaiters: Array<() => void> = [];
  readonly #lockedWaiters: Array<() => void> = [];

  constructor(ctx: ConstructorParameters<typeof Sandbox<RunnerEnv>>[0], env: RunnerEnv) {
    super(ctx, env);
    // DO の再起動・クラッシュ・退避からの復帰時に、KV へ残留した checkout / install 設定を
    // 起動直後に必ず locked へリセットし fail-closed を保証する。
    // 永続化済みの logicalSandboxId と destroyed フラグも同時に復元する。
    this.ctx.blockConcurrencyWhile(async () => {
      const storage = this.ctx.storage;
      if (storage && typeof storage.get === "function") {
        const [storedLogicalId, storedDestroyed] = await Promise.all([
          storage.get<string>(LOGICAL_SANDBOX_ID_STORAGE_KEY),
          storage.get<boolean>(DESTROYED_STORAGE_KEY),
        ]);
        if (typeof storedLogicalId === "string" && storedLogicalId.length > 0) {
          this.#logicalSandboxId = storedLogicalId;
        }
        if (storedDestroyed === true) {
          this.#destroyed = true;
        }
      }
      this.usingInterception = true;
      await this.applyOutboundInterceptionPromise;
      if (this.#logicalSandboxId !== undefined) {
        await this.setOutboundHandler("locked", {
          logicalSandboxId: this.#logicalSandboxId,
        } satisfies LockedEgressParams);
      } else {
        await this.setOutboundHandler("locked");
      }
    });
  }

  /**
   * ContainerProxy の checkout ハンドラから RPC 経由で呼ばれるオンメモリ認証解決。
   * checkout 実行中の exec() 待機中に再入呼び出しされるため、排他ゲートは通さない。
   */
  async getCheckoutAuthorization(tokenId: string, repository: string): Promise<string | null> {
    const auth = this.#checkoutAuth;
    if (!auth) {
      return null;
    }
    if (Date.now() > auth.expiresAt) {
      this.#checkoutAuth = null;
      return null;
    }
    if (auth.tokenId !== tokenId || auth.repository !== repository.toLowerCase()) {
      return null;
    }
    return auth.authorization;
  }

  /**
   * 外向き通信ポリシー・排他制御・実行時間上限を伴ってコマンドを実行する。
   * - `locked`（省略時含む）: 通常ゲート（排他フェーズ中は待機）で全遮断のまま実行する。
   * - `checkout` / `install`: 排他ゲートを取得し、TTL 付きポリシーを一時適用して実行後、
   *   成否に関わらず必ずオンメモリ認証を破棄して `locked` へ復帰する。
   */
  async execWithEgress(
    command: string,
    options?: SandboxExecOptions,
    logicalSandboxId?: string,
  ): Promise<ExecResult> {
    const egress = options?.egress;
    const phase: EgressPhase = egress?.profile ?? "locked";
    // 不正な timeoutMs でゲート待機やコンテナ破棄が走らないよう事前に検証・解決する
    const timeoutMs = resolveExecTimeoutMs(phase, options?.timeoutMs);
    const allowReinitialize = egress?.profile === "checkout" && egress.resetContainer === true;
    // 破棄済み DO への遅延呼び出しが logicalSandboxId ストレージを上書きしないよう先に拒否する
    if (!allowReinitialize) {
      this.#assertNotPermanentlyDestroyed();
    }
    const effectiveLogicalId = await this.#rememberLogicalSandboxId(logicalSandboxId);
    // ゲート待機前に破棄世代を捕捉し、待機中に destroyGuarded() が走った場合の復活・egress 再開放を防ぐ
    const entryEpoch = this.#destroyEpoch;

    if (!egress || egress.profile === "locked") {
      return this.#withLockedGate(entryEpoch, () =>
        this.#execTimed(command, timeoutMs, entryEpoch, "locked", effectiveLogicalId),
      );
    }

    if (egress.profile === "checkout") {
      return this.#withExclusiveGate(entryEpoch, "checkout", allowReinitialize, async () => {
        if (egress.resetContainer) {
          await this.destroy();
          this.#assertNotDestroyedDuringPhase(entryEpoch, "checkout");
          await this.#clearDestroyedFlag();
        }
        // resetContainer 時はコンテナのコールドスタート時間を挟むため、起動予算込みで TTL を確保する
        // （完了・失敗時は finally で即時失効・locked 復帰されるため実効的な開放窓は増えない）
        const egressTtlMs = egress.resetContainer
          ? Math.max(
              CHECKOUT_EGRESS_TTL_MS,
              timeoutMs + CONTAINER_STARTUP_BUFFER_MS + TIMEOUT_KILL_GRACE_SECONDS * 1_000,
            )
          : CHECKOUT_EGRESS_TTL_MS;
        const expiresAt = Date.now() + egressTtlMs;
        let tokenId: string | undefined;
        if (egress.githubToken !== undefined && egress.githubToken.length > 0) {
          tokenId = crypto.randomUUID();
          this.#checkoutAuth = {
            tokenId,
            repository: egress.repository.toLowerCase(),
            authorization: `Basic ${btoa(`x-access-token:${egress.githubToken}`)}`,
            expiresAt,
          };
        }
        const params: CheckoutEgressParams = {
          repository: egress.repository,
          expiresAt,
          ...(tokenId !== undefined ? { tokenId } : {}),
          ...(effectiveLogicalId !== undefined ? { logicalSandboxId: effectiveLogicalId } : {}),
        };
        try {
          await this.setOutboundHandler("checkout", params);
          this.#assertNotDestroyedDuringPhase(entryEpoch, "checkout");
          return await this.#execTimed(
            command,
            timeoutMs,
            entryEpoch,
            "checkout",
            effectiveLogicalId,
          );
        } finally {
          this.#checkoutAuth = null;
          await this.#resetToLocked(effectiveLogicalId);
        }
      });
    }

    return this.#withExclusiveGate(entryEpoch, "install", false, async () => {
      const expiresAt = Date.now() + INSTALL_EGRESS_TTL_MS;
      const params: InstallEgressParams = {
        expiresAt,
        ...(effectiveLogicalId !== undefined ? { logicalSandboxId: effectiveLogicalId } : {}),
      };
      try {
        await this.setOutboundHandler("install", params);
        this.#assertNotDestroyedDuringPhase(entryEpoch, "install");
        return await this.#execTimed(command, timeoutMs, entryEpoch, "install", effectiveLogicalId);
      } finally {
        await this.#resetToLocked(effectiveLogicalId);
      }
    });
  }

  /**
   * サンドボックスコンテナを安全に破棄する。
   * `#egressPoisoned` 状態やハング中の排他フェーズでも破棄をブロックしないようゲートは経由せず、
   * `destroyed` 永続化・オンメモリ認証クリア・`locked` 復帰試行の後に必ず `this.destroy()` を実行する。
   */
  async destroyGuarded(logicalSandboxId?: string): Promise<void> {
    this.#destroyEpoch += 1;
    this.#destroyed = true;
    this.#checkoutAuth = null;
    const effectiveLogicalId = await this.#rememberLogicalSandboxId(logicalSandboxId);
    const startedAt = Date.now();
    let resetError: string | undefined;
    try {
      await this.#persistDestroyedFlag();
      try {
        await this.applyOutboundInterceptionPromise;
        if (effectiveLogicalId !== undefined) {
          await this.setOutboundHandler("locked", {
            logicalSandboxId: effectiveLogicalId,
          } satisfies LockedEgressParams);
        } else {
          await this.setOutboundHandler("locked");
        }
      } catch (error) {
        resetError = error instanceof Error ? error.message : String(error);
      }
      await this.destroy();
      console.info({
        event: "sandbox.lifecycle.destroy",
        outcome: "success",
        ...(effectiveLogicalId !== undefined ? { logicalSandboxId: effectiveLogicalId } : {}),
        ...(resetError !== undefined ? { resetError } : {}),
        durationMs: Date.now() - startedAt,
      });
    } catch (error) {
      console.error({
        event: "sandbox.lifecycle.destroy",
        outcome: "error",
        ...(effectiveLogicalId !== undefined ? { logicalSandboxId: effectiveLogicalId } : {}),
        ...(resetError !== undefined ? { resetError } : {}),
        durationMs: Date.now() - startedAt,
        error: error instanceof Error ? error.message : String(error),
      });
      throw error;
    }
  }

  async #execTimed(
    command: string,
    timeoutMs: number,
    expectedEpoch: number,
    phase: EgressPhase,
    logicalSandboxId?: string,
  ): Promise<ExecResult> {
    const nonce = crypto.randomUUID();
    const wrapped = wrapCommandWithTimeout(command, timeoutMs, nonce);
    const outerTimeoutMs = computeOuterTimeoutMs(timeoutMs);
    let raw: { readonly stdout: string; readonly stderr: string; readonly exitCode: number };
    try {
      raw = await this.exec(wrapped, { timeout: outerTimeoutMs });
    } catch (error) {
      throw classifyTransientSandboxError(error, {
        operation: `exec:${phase}`,
        logicalSandboxId,
      });
    }
    this.#assertNotDestroyedDuringPhase(expectedEpoch, phase);
    return extractTimedOutResult(raw, nonce, timeoutMs);
  }

  #assertNotDestroyedDuringPhase(expectedEpoch: number, phase: EgressPhase): void {
    if (this.#destroyEpoch !== expectedEpoch) {
      throw new Error(`sandbox was destroyed during ${phase} phase`);
    }
  }

  #assertNotPermanentlyDestroyed(): void {
    if (this.#destroyed) {
      throw new Error("sandbox has been destroyed");
    }
  }

  /** 排他フェーズ（checkout / install）と競合しないようゲート経由でファイルを読み取る。 */
  async readFileGuarded(path: string, logicalSandboxId?: string): Promise<string> {
    this.#assertNotPermanentlyDestroyed();
    const effectiveLogicalId = await this.#rememberLogicalSandboxId(logicalSandboxId);
    const entryEpoch = this.#destroyEpoch;
    return this.#withLockedGate(entryEpoch, async () => {
      try {
        const file = await this.readFile(path);
        this.#assertNotDestroyedDuringPhase(entryEpoch, "locked");
        return file.content;
      } catch (error) {
        throw classifyTransientSandboxError(error, {
          operation: "readFile",
          logicalSandboxId: effectiveLogicalId,
        });
      }
    });
  }

  /** 排他フェーズ（checkout / install）と競合しないようゲート経由でファイルを書き込む。 */
  async writeFileGuarded(path: string, content: string, logicalSandboxId?: string): Promise<void> {
    this.#assertNotPermanentlyDestroyed();
    const effectiveLogicalId = await this.#rememberLogicalSandboxId(logicalSandboxId);
    const entryEpoch = this.#destroyEpoch;
    await this.#withLockedGate(entryEpoch, async () => {
      try {
        await this.writeFile(path, content);
        this.#assertNotDestroyedDuringPhase(entryEpoch, "locked");
      } catch (error) {
        throw classifyTransientSandboxError(error, {
          operation: "writeFile",
          logicalSandboxId: effectiveLogicalId,
        });
      }
    });
  }

  /** 排他フェーズ（checkout / install）と競合しないようゲート経由でファイル一覧を取得する。 */
  async listFilesGuarded(path: string, logicalSandboxId?: string): Promise<string[]> {
    this.#assertNotPermanentlyDestroyed();
    const effectiveLogicalId = await this.#rememberLogicalSandboxId(logicalSandboxId);
    const entryEpoch = this.#destroyEpoch;
    return this.#withLockedGate(entryEpoch, async () => {
      try {
        const listing = await this.listFiles(path);
        this.#assertNotDestroyedDuringPhase(entryEpoch, "locked");
        return listing.files.map((file) => file.name);
      } catch (error) {
        throw classifyTransientSandboxError(error, {
          operation: "listFiles",
          logicalSandboxId: effectiveLogicalId,
        });
      }
    });
  }

  async #rememberLogicalSandboxId(logicalSandboxId?: string): Promise<string | undefined> {
    if (logicalSandboxId !== undefined && logicalSandboxId.length > 0) {
      if (this.#logicalSandboxId !== logicalSandboxId) {
        this.#logicalSandboxId = logicalSandboxId;
        const storage = this.ctx.storage;
        if (storage && typeof storage.put === "function") {
          try {
            await storage.put(LOGICAL_SANDBOX_ID_STORAGE_KEY, logicalSandboxId);
          } catch (error) {
            // ストレージ書込失敗時はオンメモリ値を保持して継続する
            console.warn({
              event: "sandbox.storage.write_failed",
              key: LOGICAL_SANDBOX_ID_STORAGE_KEY,
              logicalSandboxId,
              error: error instanceof Error ? error.message : String(error),
            });
          }
        }
      }
    }
    return this.#logicalSandboxId;
  }

  async #persistDestroyedFlag(): Promise<void> {
    const storage = this.ctx.storage;
    if (storage && typeof storage.put === "function") {
      try {
        await storage.put(DESTROYED_STORAGE_KEY, true);
      } catch (error) {
        // 破棄自体は必ず続行する
        console.warn({
          event: "sandbox.storage.write_failed",
          key: DESTROYED_STORAGE_KEY,
          ...(this.#logicalSandboxId !== undefined
            ? { logicalSandboxId: this.#logicalSandboxId }
            : {}),
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }
  }

  async #clearDestroyedFlag(): Promise<void> {
    this.#destroyed = false;
    const storage = this.ctx.storage;
    if (storage && typeof storage.delete === "function") {
      try {
        await storage.delete(DESTROYED_STORAGE_KEY);
      } catch (error) {
        // 削除失敗は次回の明示 resetContainer で再試行される
        console.warn({
          event: "sandbox.storage.delete_failed",
          key: DESTROYED_STORAGE_KEY,
          ...(this.#logicalSandboxId !== undefined
            ? { logicalSandboxId: this.#logicalSandboxId }
            : {}),
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }
  }

  async #resetToLocked(logicalSandboxId?: string): Promise<void> {
    const applyLocked = () =>
      logicalSandboxId !== undefined
        ? this.setOutboundHandler("locked", { logicalSandboxId } satisfies LockedEgressParams)
        : this.setOutboundHandler("locked");

    let lastError: unknown;
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        await applyLocked();
        return;
      } catch (error) {
        lastError = error;
      }
    }

    // locked への復帰が最終的に失敗した場合、fail-open を防ぐため以後の操作をすべて遮断し、
    // コンテナ破棄と DO 中断を試みる。
    this.#egressPoisoned = true;
    console.error({
      event: "sandbox.egress.reset_failed",
      ...(logicalSandboxId !== undefined ? { logicalSandboxId } : {}),
      error: lastError instanceof Error ? lastError.message : String(lastError),
    });
    try {
      await this.destroy();
    } catch {
      // コンテナ破棄の二次エラーより元の復帰失敗を優先する
    }
    this.ctx.abort?.("failed to restore locked sandbox egress policy");
    throw lastError;
  }

  #assertEgressHealthy(): void {
    if (this.#egressPoisoned) {
      throw new Error(
        "sandbox egress policy is in a poisoned state after failing to restore locked mode",
      );
    }
  }

  async #withLockedGate<T>(entryEpoch: number, fn: () => Promise<T>): Promise<T> {
    this.#assertEgressHealthy();
    this.#assertNotDestroyedDuringPhase(entryEpoch, "locked");
    this.#assertNotPermanentlyDestroyed();
    if (this.#exclusiveActive || this.#exclusiveWaiters.length > 0) {
      await new Promise<void>((resolve) => {
        this.#lockedWaiters.push(resolve);
      });
    } else {
      this.#activeLockedOps += 1;
    }
    try {
      this.#assertEgressHealthy();
      await this.applyOutboundInterceptionPromise;
      this.#assertNotDestroyedDuringPhase(entryEpoch, "locked");
      this.#assertNotPermanentlyDestroyed();
      return await fn();
    } finally {
      this.#activeLockedOps -= 1;
      this.#drainGate();
    }
  }

  async #withExclusiveGate<T>(
    entryEpoch: number,
    phase: Extract<EgressPhase, "checkout" | "install">,
    allowReinitialize: boolean,
    fn: () => Promise<T>,
  ): Promise<T> {
    this.#assertEgressHealthy();
    this.#assertNotDestroyedDuringPhase(entryEpoch, phase);
    if (!allowReinitialize) {
      this.#assertNotPermanentlyDestroyed();
    }
    if (this.#exclusiveActive || this.#activeLockedOps > 0) {
      await new Promise<void>((resolve) => {
        this.#exclusiveWaiters.push(resolve);
      });
    } else {
      this.#exclusiveActive = true;
    }
    try {
      this.#assertEgressHealthy();
      await this.applyOutboundInterceptionPromise;
      this.#assertNotDestroyedDuringPhase(entryEpoch, phase);
      if (!allowReinitialize) {
        this.#assertNotPermanentlyDestroyed();
      }
      return await fn();
    } finally {
      this.#exclusiveActive = false;
      this.#drainGate();
    }
  }

  #drainGate(): void {
    if (this.#exclusiveActive) {
      return;
    }
    if (this.#exclusiveWaiters.length > 0) {
      if (this.#activeLockedOps === 0) {
        const next = this.#exclusiveWaiters.shift();
        if (next) {
          this.#exclusiveActive = true;
          next();
        }
      }
      return;
    }
    while (this.#lockedWaiters.length > 0) {
      const next = this.#lockedWaiters.shift();
      if (next) {
        this.#activeLockedOps += 1;
        next();
      }
    }
  }
}

function asLockedParams(raw: unknown): LockedEgressParams | undefined {
  if (typeof raw !== "object" || raw === null) {
    return undefined;
  }
  const logicalSandboxId = (raw as { logicalSandboxId?: unknown }).logicalSandboxId;
  return typeof logicalSandboxId === "string" ? { logicalSandboxId } : undefined;
}

function asCheckoutParams(raw: unknown): CheckoutEgressParams | undefined {
  if (typeof raw !== "object" || raw === null) {
    return undefined;
  }
  const record = raw as Record<string, unknown>;
  if (typeof record.repository !== "string" || typeof record.expiresAt !== "number") {
    return undefined;
  }
  return {
    repository: record.repository,
    expiresAt: record.expiresAt,
    ...(typeof record.tokenId === "string" ? { tokenId: record.tokenId } : {}),
    ...(typeof record.logicalSandboxId === "string"
      ? { logicalSandboxId: record.logicalSandboxId }
      : {}),
  };
}

function asInstallParams(raw: unknown): InstallEgressParams | undefined {
  if (typeof raw !== "object" || raw === null) {
    return undefined;
  }
  const record = raw as Record<string, unknown>;
  if (typeof record.expiresAt !== "number") {
    return undefined;
  }
  return {
    expiresAt: record.expiresAt,
    ...(typeof record.logicalSandboxId === "string"
      ? { logicalSandboxId: record.logicalSandboxId }
      : {}),
  };
}

const lockedOutboundHandler = (
  request: Request,
  _env: unknown,
  ctx: { readonly containerId: string; readonly params?: unknown },
): Promise<Response> =>
  handleOutboundRequest(
    request,
    { phase: "locked", params: asLockedParams(ctx.params) },
    { containerId: ctx.containerId },
  );

// 重要: TypeScript target=ES2022 ではクラス本体内の `static outbound = ...` が
// 親クラス Container の static setter をシャドウしてしまうため、必ずクラス外で代入する。
ReviewSandbox.outboundHandlers = {
  locked: lockedOutboundHandler,
  checkout: (request, env, ctx) => {
    const runnerEnv = env as unknown as RunnerEnv;
    return handleOutboundRequest(
      request,
      { phase: "checkout", params: asCheckoutParams(ctx.params) },
      { containerId: ctx.containerId },
      {
        resolveCheckoutAuthorization: async (tokenId, repository) => {
          const stub = runnerEnv.Sandbox.get(runnerEnv.Sandbox.idFromString(ctx.containerId));
          return stub.getCheckoutAuthorization(tokenId, repository);
        },
      },
    );
  },
  install: (request, env, ctx) => {
    const runnerEnv = env as unknown as RunnerEnv;
    const installParams = asInstallParams(ctx.params);
    let extraInstallHosts: readonly string[];
    try {
      extraInstallHosts = parseExtraAllowedHosts(runnerEnv.SANDBOX_EXTRA_ALLOWED_HOSTS);
    } catch (error) {
      console.error({
        event: "sandbox.egress.config_error",
        ...(installParams?.logicalSandboxId !== undefined
          ? { logicalSandboxId: installParams.logicalSandboxId }
          : {}),
        error: error instanceof Error ? error.message : String(error),
      });
      // 不正な追加ホスト設定時は fail-closed（expiresAt: NaN により invalid_policy_params で 403、
      // logicalSandboxId は監査ログへ引き継ぐ）
      return handleOutboundRequest(
        request,
        {
          phase: "install",
          params: {
            expiresAt: Number.NaN,
            ...(installParams?.logicalSandboxId !== undefined
              ? { logicalSandboxId: installParams.logicalSandboxId }
              : {}),
          },
        },
        { containerId: ctx.containerId },
      );
    }
    return handleOutboundRequest(
      request,
      { phase: "install", params: installParams },
      { containerId: ctx.containerId },
      { extraInstallHosts },
    );
  },
};

ReviewSandbox.outbound = lockedOutboundHandler;

/**
 * gateway の Durable Object から service binding 経由で呼ばれる RPC の入口。
 * 63 文字安全な物理 `sandboxId` と監査ログ用 `logicalSandboxId` (`SandboxTarget`) を分離受領し、
 * 無言の切り詰めを行わず厳格に検証したうえで `ReviewSandbox` DO へ委譲する。
 */
export class SandboxEntrypoint extends WorkerEntrypoint<RunnerEnv> implements SandboxService {
  async exec(
    target: SandboxTarget,
    command: string,
    options?: SandboxExecOptions,
  ): Promise<ExecResult> {
    const validated = validateSandboxTarget(target);
    try {
      return await this.#sandbox(validated.sandboxId).execWithEgress(
        command,
        options,
        validated.logicalSandboxId,
      );
    } catch (error) {
      throw classifyTransientSandboxError(error, {
        operation: "rpc:exec",
        sandboxId: validated.sandboxId,
        logicalSandboxId: validated.logicalSandboxId,
        skipAlreadyFormatted: true,
      });
    }
  }

  async readFile(target: SandboxTarget, path: string): Promise<string> {
    const validated = validateSandboxTarget(target);
    try {
      return await this.#sandbox(validated.sandboxId).readFileGuarded(
        path,
        validated.logicalSandboxId,
      );
    } catch (error) {
      throw classifyTransientSandboxError(error, {
        operation: "rpc:readFile",
        sandboxId: validated.sandboxId,
        logicalSandboxId: validated.logicalSandboxId,
        skipAlreadyFormatted: true,
      });
    }
  }

  async writeFile(target: SandboxTarget, path: string, content: string): Promise<void> {
    const validated = validateSandboxTarget(target);
    try {
      await this.#sandbox(validated.sandboxId).writeFileGuarded(
        path,
        content,
        validated.logicalSandboxId,
      );
    } catch (error) {
      throw classifyTransientSandboxError(error, {
        operation: "rpc:writeFile",
        sandboxId: validated.sandboxId,
        logicalSandboxId: validated.logicalSandboxId,
        skipAlreadyFormatted: true,
      });
    }
  }

  async listFiles(target: SandboxTarget, path: string): Promise<string[]> {
    const validated = validateSandboxTarget(target);
    try {
      return await this.#sandbox(validated.sandboxId).listFilesGuarded(
        path,
        validated.logicalSandboxId,
      );
    } catch (error) {
      throw classifyTransientSandboxError(error, {
        operation: "rpc:listFiles",
        sandboxId: validated.sandboxId,
        logicalSandboxId: validated.logicalSandboxId,
        skipAlreadyFormatted: true,
      });
    }
  }

  async destroy(target: SandboxTarget): Promise<void> {
    const validated = validateSandboxTarget(target);
    await this.#sandbox(validated.sandboxId).destroyGuarded(validated.logicalSandboxId);
  }

  #sandbox(sandboxId: string) {
    return getSandbox(this.env.Sandbox, sandboxId, { normalizeId: true });
  }
}

export default {
  // 公開する HTTP の口は無い。呼び出しはすべて SandboxEntrypoint への RPC で受ける
  async fetch(): Promise<Response> {
    return new Response(null, { status: 404 });
  },
} satisfies ExportedHandler<RunnerEnv>;
