import {
  bindSandbox,
  buildSandboxTarget,
  inspectProject,
  isSandboxCapacityOrStartupError,
  parseSandboxTransientError,
  SandboxCommandError,
  type SandboxExecutionMode,
  type SandboxInstallMode,
  type SandboxLeaseExecutionMode,
  type SandboxLeaseRole,
  type SandboxPort,
  type SandboxService,
  type SandboxTarget,
  setupProject,
} from "@repo/harness";
import type { LifecycleJobOutcome, LifecycleJobs } from "agents/lifecycle";

import type { SessionLease, SessionLeaseStore } from "./session-leases.js";

/** サンドボックスの最大生存時間（既定 30 分）。異常終了やハングでもこの時間で強制破棄する。 */
export const DEFAULT_SANDBOX_MAX_LIFETIME_MS = 30 * 60 * 1_000;

/** DO 退避などで完了監視が失われた場合にアイドル破棄を救済するポーリング間隔（既定 60 秒）。 */
export const DEFAULT_SANDBOX_CLEANUP_POLL_MS = 60 * 1_000;

/** 破棄 RPC の待機上限（既定 30 秒）。制御プレーン無応答時に次回チェックアウトを止めないための上限。 */
export const DEFAULT_SANDBOX_DESTROY_TIMEOUT_MS = 30_000;

/** 破棄失敗時のバックオフ基準待機時間（既定 30 秒）。 */
export const DEFAULT_DESTROY_RETRY_BASE_DELAY_MS = 30_000;

/** 破棄リトライ上限回数（超過時は Runner 側 sleepAfter の自動停止に委ねる）。 */
export const DESTROY_MAX_RETRIES = 5;

/** コンテナ上限枯渇 (503) / 起動タイムアウト時の指数バックオフ基底待機時間（15s→30s→60s→120s）。 */
export const DEFAULT_PROVISION_RETRY_DELAYS_MS: readonly number[] = [
  15_000, 30_000, 60_000, 120_000,
] as const;

/** 遅延再試行バックオフの既定ジッター幅（±20%）。 */
export const DEFAULT_PROVISION_JITTER_RATIO = 0.2;

/** `retryAfterMs` を尊重する際の上限待機時間（180 秒）。 */
export const MAX_PROVISION_RETRY_DELAY_MS = 180_000;

/** DO 退避後の孤立リースを回収するまでの猶予時間（既定 15 秒）。 */
export const DEFAULT_SANDBOX_IDLE_GRACE_MS = 15_000;

export const SANDBOX_CLEANUP_JOB_ID = "sandbox-cleanup";
export const SANDBOX_CLEANUP_JOB_FN = "cleanupSandbox";
export const SANDBOX_PROVISION_RETRY_JOB_FN = "retrySandboxProvision";
export const SANDBOX_DESTROY_RETRY_JOB_FN = "retrySandboxDestroy";

const SANDBOX_CLEANUP_HUNG_TIMEOUT_SECONDS = 120;
/** `@cloudflare/sandbox` 内部リトライ予算 (120〜150s) + checkout (120s) を上回るハング判定閾値。 */
const SANDBOX_PROVISION_HUNG_TIMEOUT_SECONDS = 300;
const ABORT_WAIT_TIMEOUT_MS = 10_000;
const MIN_SWEEP_RESCHEDULE_MS = 50;

const SANDBOX_LEASE_SELECT_COLUMNS = `lease_id, run_id, generation, role, role_slug, seq,
  sandbox_id, logical_sandbox_id, repository, pull_number, head_sha, installation_id,
  owner_kind, execution_mode, install_mode, install_state, status,
  test_commands_json, retry_count, next_retry_at, destroy_retry_count, last_error,
  expires_at, created_at, updated_at, destroyed_at`;

export type SandboxLeaseStatus =
  | "provisioning"
  | "retry_scheduled"
  | "ready"
  | "destroying"
  | "destroyed"
  | "failed";

export type SandboxInstallState = "pending" | "installing" | "installed" | "skipped" | "failed";

export type SandboxOwnerKind = "session" | "direct";

export type SandboxDestroyReason =
  | "review_completed"
  | "stage_completed"
  | "verifier_completed"
  | "setup_failed"
  | "ttl_expired"
  | "idle_after_recovery"
  | "superseded"
  | "pr_closed";

export interface SandboxLease {
  readonly leaseId: string;
  readonly runId: string;
  readonly generation: number;
  readonly role: SandboxLeaseRole;
  readonly roleSlug: string;
  readonly seq: number;
  readonly target: SandboxTarget;
  readonly repository: string;
  readonly pullNumber: number;
  readonly headSha: string;
  readonly installationId: number;
  readonly ownerKind: SandboxOwnerKind;
  readonly executionMode: SandboxLeaseExecutionMode;
  readonly installMode: SandboxInstallMode;
  readonly installState: SandboxInstallState;
  readonly status: SandboxLeaseStatus;
  readonly testCommands: readonly string[];
  readonly retryCount: number;
  readonly nextRetryAt: number | null;
  readonly destroyRetryCount: number;
  readonly lastError: string | null;
  readonly expiresAt: number;
  readonly createdAt: number;
  readonly updatedAt: number;
  readonly destroyedAt: number | null;
}

export interface AcquireSandboxOptions {
  readonly runId: string;
  readonly generation: number;
  readonly role: SandboxLeaseRole;
  readonly roleSlug: string;
  readonly repository: string;
  readonly pullNumber: number;
  readonly headSha: string;
  readonly installationId: number;
  /** 既定: `"session"`。Step 1 など Pi 会話に紐づかない決定論的実行では `"direct"`。 */
  readonly ownerKind?: SandboxOwnerKind | undefined;
  /** 既定: `"full"`。外部フォーク PR / `ci_script_hazard` では `"static_only"`。 */
  readonly executionMode?: SandboxLeaseExecutionMode | undefined;
  /** 既定: `"lazy"`（CI 通過済み PR 向け）。即時依存インストールが必要な場合は `"eager"`。 */
  readonly installMode?: SandboxInstallMode | undefined;
}

export type AcquireSandboxResult =
  | { readonly status: "ready"; readonly lease: SandboxLease }
  | {
      readonly status: "retry_scheduled";
      readonly lease: SandboxLease;
      readonly nextRetryAt: number;
    };

export interface ReleaseSandboxOptions {
  readonly forceAbortSessions?: boolean | undefined;
  readonly swallowErrors?: boolean | undefined;
  readonly finalStatus?: "destroyed" | "failed" | undefined;
}

export interface SandboxPoolDeps {
  readonly sql: SqlStorage;
  readonly runner: SandboxService;
  readonly jobs: LifecycleJobs;
  readonly sessions: SessionLeaseStore;
  readonly getCheckoutToken: (installationId: number, repositoryName: string) => Promise<string>;
  readonly abortSession: (conversationId: string) => Promise<void>;
  readonly hasPendingSessionWork: (conversationId: string) => Promise<boolean>;
  readonly isDeliveryDeferred?: ((leaseId: string) => boolean) | undefined;
  readonly isAdmittingStart?: (() => boolean) | undefined;
  readonly onProvisionReady?: ((lease: SandboxLease) => Promise<void>) | undefined;
  readonly onProvisionFailed?:
    | ((lease: SandboxLease, errorMessage: string) => Promise<void>)
    | undefined;
  readonly getMaxLifetimeMs: () => number;
  readonly getCleanupPollMs: () => number;
  readonly getDestroyRetryBaseDelayMs: () => number;
  readonly getDestroyTimeoutMs: () => number;
  readonly getProvisionRetryDelaysMs: () => readonly number[];
  readonly getIdleGraceMs: () => number;
  readonly random?: (() => number) | undefined;
  readonly now?: (() => number) | undefined;
}

interface SandboxLeaseRow {
  [key: string]: SqlStorageValue;
  readonly lease_id: string;
  readonly run_id: string;
  readonly generation: number;
  readonly role: SandboxLeaseRole;
  readonly role_slug: string;
  readonly seq: number;
  readonly sandbox_id: string;
  readonly logical_sandbox_id: string;
  readonly repository: string;
  readonly pull_number: number;
  readonly head_sha: string;
  readonly installation_id: number;
  readonly owner_kind: SandboxOwnerKind;
  readonly execution_mode: SandboxLeaseExecutionMode;
  readonly install_mode: SandboxInstallMode;
  readonly install_state: SandboxInstallState;
  readonly status: SandboxLeaseStatus;
  readonly test_commands_json: string;
  readonly retry_count: number;
  readonly next_retry_at: number | null;
  readonly destroy_retry_count: number;
  readonly last_error: string | null;
  readonly expires_at: number;
  readonly created_at: number;
  readonly updated_at: number;
  readonly destroyed_at: number | null;
}

export function provisionRetryJobId(leaseId: string): string {
  return `sandbox-provision:${leaseId}`;
}

export function destroyRetryJobId(leaseId: string): string {
  return `sandbox-destroy:${leaseId}`;
}

/**
 * コンテナ上限枯渇 (503) / 起動タイムアウト時のジッター付き指数バックオフ待機時間を算出する。
 * 既定では 15s → 30s → 60s → 120s に ±20% のジッターを加える。
 */
export function computeProvisionRetryDelayMs(
  retryIndex: number,
  options: {
    readonly baseDelaysMs?: readonly number[] | undefined;
    readonly jitterRatio?: number | undefined;
    readonly random?: (() => number) | undefined;
    readonly retryAfterMs?: number | undefined;
  } = {},
): number {
  const baseDelays = options.baseDelaysMs ?? DEFAULT_PROVISION_RETRY_DELAYS_MS;
  if (baseDelays.length === 0) {
    throw new RangeError("baseDelaysMs must contain at least one delay");
  }
  const clampedIndex = Math.min(Math.max(0, Math.floor(retryIndex)), baseDelays.length - 1);
  const baseMs = baseDelays[clampedIndex] ?? DEFAULT_PROVISION_RETRY_DELAYS_MS[0] ?? 15_000;
  const jitterRatio = options.jitterRatio ?? DEFAULT_PROVISION_JITTER_RATIO;
  const rawRandom = (options.random ?? Math.random)();
  const normalizedRandom = Number.isFinite(rawRandom) ? Math.min(1, Math.max(0, rawRandom)) : 0.5;
  const factor = 1 - jitterRatio + normalizedRandom * (2 * jitterRatio);
  const jittered = Math.max(1, Math.round(baseMs * factor));
  if (
    options.retryAfterMs !== undefined &&
    Number.isFinite(options.retryAfterMs) &&
    options.retryAfterMs > 0
  ) {
    const cap = Math.max(MAX_PROVISION_RETRY_DELAY_MS, baseMs);
    return Math.min(cap, Math.max(jittered, Math.ceil(options.retryAfterMs)));
  }
  return jittered;
}

/**
 * リポジトリ内フックや fsmonitor を無効化した安全な shallow checkout コマンドを組み立てる。
 */
export function buildCheckoutCommand(repository: string, headSha: string): string {
  const repoUrl = `https://github.com/${repository}.git`;
  const gitFlags = "-c core.hooksPath=/dev/null -c core.fsmonitor=false";
  return [
    `git ${gitFlags} init -q`,
    `GIT_TERMINAL_PROMPT=0 git ${gitFlags} fetch --depth 1 ${repoUrl} -- ${headSha}`,
    `git ${gitFlags} checkout -q --force FETCH_HEAD`,
    `git ${gitFlags} clean -fdx -q`,
  ].join(" && ");
}

/**
 * マルチ Agent 独立 Sandbox プール管理（DO SQLite `sandbox_leases` ベース）。
 *
 * - 63 文字安全な物理 ID + 監査ログ用 `logicalSandboxId` を採番
 * - 503 / 起動タイムアウト時は `Lifecycle.jobs` でジッター付き指数バックオフ遅延再試行（15s→30s→60s→120s）
 * - Lazy Install（軽量 checkout のみで起動し、初回 `exec` / `write_file` 時のみ DO 制御下で `egress: install` → `locked`）
 * - 段階的即座破棄（Main 終了直後・各 Verifier 完了個体から順次即 `destroy()`、Step 4〜5 はコンテナ 0）
 */
export class SandboxPool {
  readonly #deps: SandboxPoolDeps;
  readonly #inflightProvisions = new Set<string>();
  readonly #inflightInstalls = new Map<string, Promise<void>>();
  readonly #inflightDestroys = new Map<string, Promise<{ readonly destroyed: boolean }>>();
  readonly #liveDirectLeases = new Set<string>();

  constructor(deps: SandboxPoolDeps) {
    this.#deps = deps;
    this.ensureSchema();
  }

  ensureSchema(): void {
    this.#deps.sql.exec(`CREATE TABLE IF NOT EXISTS sandbox_seq (
      id INTEGER PRIMARY KEY CHECK (id = 1),
      next_seq INTEGER NOT NULL
    )`);
    this.#deps.sql.exec(`CREATE TABLE IF NOT EXISTS sandbox_leases (
      lease_id TEXT PRIMARY KEY,
      run_id TEXT NOT NULL,
      generation INTEGER NOT NULL,
      role TEXT NOT NULL,
      role_slug TEXT NOT NULL,
      seq INTEGER NOT NULL,
      sandbox_id TEXT NOT NULL UNIQUE,
      logical_sandbox_id TEXT NOT NULL,
      repository TEXT NOT NULL,
      pull_number INTEGER NOT NULL,
      head_sha TEXT NOT NULL,
      installation_id INTEGER NOT NULL,
      owner_kind TEXT NOT NULL DEFAULT 'session',
      execution_mode TEXT NOT NULL DEFAULT 'full',
      install_mode TEXT NOT NULL DEFAULT 'lazy',
      install_state TEXT NOT NULL DEFAULT 'pending',
      status TEXT NOT NULL,
      test_commands_json TEXT NOT NULL DEFAULT '[]',
      retry_count INTEGER NOT NULL DEFAULT 0,
      next_retry_at INTEGER,
      destroy_retry_count INTEGER NOT NULL DEFAULT 0,
      last_error TEXT,
      expires_at INTEGER NOT NULL,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      destroyed_at INTEGER
    )`);
    this.#deps.sql.exec(`CREATE INDEX IF NOT EXISTS idx_sandbox_leases_run_status
      ON sandbox_leases (run_id, status)`);
    this.#deps.sql.exec(`CREATE INDEX IF NOT EXISTS idx_sandbox_leases_status_expires
      ON sandbox_leases (status, expires_at)`);
  }

  /** 新しい独立 Sandbox を確保し、checkout（および eager 時は setupProject）を実行する。 */
  async acquire(options: AcquireSandboxOptions): Promise<AcquireSandboxResult> {
    this.ensureSchema();
    const ownerKind: SandboxOwnerKind = options.ownerKind ?? "session";
    const executionMode: SandboxLeaseExecutionMode = options.executionMode ?? "full";
    const installMode: SandboxInstallMode =
      executionMode === "static_only" ? "lazy" : (options.installMode ?? "lazy");
    const initialInstallState: SandboxInstallState =
      executionMode === "static_only"
        ? "skipped"
        : installMode === "eager"
          ? "installing"
          : "pending";

    const seq = this.#allocateSeq();
    const target = await buildSandboxTarget({
      repository: options.repository,
      pullNumber: options.pullNumber,
      runId: options.runId,
      roleSlug: options.roleSlug,
      seq,
    });
    const leaseId = crypto.randomUUID();
    const now = this.#now();
    const expiresAt = now + this.#deps.getMaxLifetimeMs();

    this.#deps.sql.exec(
      `INSERT INTO sandbox_leases (
         lease_id, run_id, generation, role, role_slug, seq,
         sandbox_id, logical_sandbox_id, repository, pull_number, head_sha, installation_id,
         owner_kind, execution_mode, install_mode, install_state, status,
         test_commands_json, retry_count, next_retry_at, destroy_retry_count, last_error,
         expires_at, created_at, updated_at, destroyed_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'provisioning', '[]', 0, NULL, 0, NULL, ?, ?, ?, NULL)`,
      leaseId,
      options.runId,
      options.generation,
      options.role,
      options.roleSlug,
      seq,
      target.sandboxId,
      target.logicalSandboxId,
      options.repository,
      options.pullNumber,
      options.headSha,
      options.installationId,
      ownerKind,
      executionMode,
      installMode,
      initialInstallState,
      expiresAt,
      now,
      now,
    );

    if (ownerKind === "direct") {
      this.#liveDirectLeases.add(leaseId);
    }
    await this.#ensureCleanupSweepScheduled(expiresAt);

    return this.#runProvisionAttempt(leaseId, { throwOnPermanentError: true });
  }

  /**
   * Lazy Install: 未インストール状態のリースに対し、DO 制御下で 1 回だけ
   * `setupProject`（`egress: install` → `locked` 復帰）を実行する。
   * 同一リースへの並列呼び出しは単一 Promise に合流し、二重インストールを防ぐ。
   */
  async ensureInstalled(leaseId: string): Promise<void> {
    const lease = this.getLease(leaseId);
    if (lease?.status !== "ready") {
      throw new Error("sandbox is no longer active; it has already been destroyed");
    }
    if (this.#now() >= lease.expiresAt) {
      throw new Error("sandbox lifetime expired");
    }
    if (lease.executionMode === "static_only") {
      throw new Error('executionMode "static_only" forbids setupProject');
    }
    if (lease.installState === "installed" || lease.installState === "skipped") {
      return;
    }
    if (lease.installState === "failed") {
      throw new Error(lease.lastError ?? "dependency installation previously failed");
    }

    const existing = this.#inflightInstalls.get(leaseId);
    if (existing) {
      return existing;
    }

    const run = (async (): Promise<void> => {
      const current = this.getLease(leaseId);
      if (current?.status !== "ready") {
        throw new Error("sandbox is no longer active; it has already been destroyed");
      }
      if (current.installState === "installed" || current.installState === "skipped") {
        return;
      }
      if (current.installState === "failed") {
        throw new Error(current.lastError ?? "dependency installation previously failed");
      }

      this.#deps.sql.exec(
        `UPDATE sandbox_leases SET install_state = 'installing', updated_at = ?
         WHERE lease_id = ? AND status = 'ready'`,
        this.#now(),
        leaseId,
      );

      try {
        const installSandbox = bindSandbox(this.#deps.runner, current.target, {
          egress: { profile: "install" },
        });
        const detection = await setupProject(installSandbox);

        const latest = this.getLease(leaseId);
        if (latest?.status !== "ready") {
          throw new Error("sandbox was destroyed during lazy install");
        }
        const nextInstallState: SandboxInstallState = detection.detected ? "installed" : "skipped";
        this.#deps.sql.exec(
          `UPDATE sandbox_leases
           SET install_state = ?, test_commands_json = ?, last_error = NULL, updated_at = ?
           WHERE lease_id = ? AND status = 'ready'`,
          nextInstallState,
          JSON.stringify(detection.testCommands),
          this.#now(),
          leaseId,
        );
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        if (isSandboxCapacityOrStartupError(error)) {
          // コンテナ枯渇等の一時障害は pending に戻して再試行可能に保つ
          this.#deps.sql.exec(
            `UPDATE sandbox_leases SET install_state = 'pending', last_error = ?, updated_at = ?
             WHERE lease_id = ? AND status = 'ready'`,
            message,
            this.#now(),
            leaseId,
          );
        } else {
          this.#deps.sql.exec(
            `UPDATE sandbox_leases SET install_state = 'failed', last_error = ?, updated_at = ?
             WHERE lease_id = ? AND status = 'ready'`,
            message,
            this.#now(),
            leaseId,
          );
        }
        throw error;
      }
    })();

    this.#inflightInstalls.set(leaseId, run);
    const clear = () => {
      if (this.#inflightInstalls.get(leaseId) === run) {
        this.#inflightInstalls.delete(leaseId);
      }
    };
    run.then(clear, clear);
    return run;
  }

  /**
   * 特定のリース・実行モードに束縛された `SandboxPort` を返す。
   * - `no_sandbox` / `leaseId === null`: 全 Sandbox 操作を即拒否
   * - `static_only`: `exec` / `write_file` を遮断し `read_file` / `list_files` のみ許可
   * - `lazy` モードの初回 `exec` / `write_file`: DO 制御下で先に `ensureInstalled` を完了させてから実行
   */
  createPortForLease(leaseId: string | null, executionMode: SandboxExecutionMode): SandboxPort {
    if (executionMode === "no_sandbox" || leaseId === null) {
      const rejectNoSandbox = async (): Promise<never> => {
        throw new Error('session has no sandbox lease (executionMode "no_sandbox")');
      };
      return {
        exec: rejectNoSandbox,
        readFile: rejectNoSandbox,
        writeFile: rejectNoSandbox,
        listFiles: rejectNoSandbox,
      };
    }

    const assertUsable = (): SandboxLease => {
      const lease = this.getLease(leaseId);
      if (lease?.status !== "ready") {
        throw new Error("sandbox is no longer active; it has already been destroyed");
      }
      if (this.#now() >= lease.expiresAt) {
        throw new Error("sandbox lifetime expired");
      }
      return lease;
    };

    const prepareMutatingOperation = async (
      toolName: "exec" | "write_file",
    ): Promise<SandboxLease> => {
      const lease = assertUsable();
      if (executionMode === "static_only" || lease.executionMode === "static_only") {
        throw new Error(`executionMode "static_only" forbids ${toolName}`);
      }
      // Lazy Install 完了前の exec / write_file では、マニフェスト・symlink 改ざんを防ぐため
      // 先にクリーンなチェックアウト状態のまま依存インストールを完了させる。
      if (lease.installState === "pending" || lease.installState === "installing") {
        await this.ensureInstalled(leaseId);
      } else if (lease.installState === "failed") {
        throw new Error(lease.lastError ?? "dependency installation previously failed");
      }
      return assertUsable();
    };

    return {
      exec: async (command, options) => {
        const active = await prepareMutatingOperation("exec");
        return bindSandbox(this.#deps.runner, active.target).exec(command, options);
      },
      readFile: async (path) => {
        const lease = assertUsable();
        return this.#deps.runner.readFile(lease.target, path);
      },
      writeFile: async (path, content) => {
        const active = await prepareMutatingOperation("write_file");
        await this.#deps.runner.writeFile(active.target, path, content);
      },
      listFiles: async (path) => {
        const lease = assertUsable();
        return this.#deps.runner.listFiles(lease.target, path);
      },
    };
  }

  /** 指定の Sandbox リースを即座に破棄する（クラッシュ耐性付き）。 */
  async release(
    leaseId: string,
    reason: SandboxDestroyReason,
    options: ReleaseSandboxOptions = {},
  ): Promise<{ readonly destroyed: boolean }> {
    const existing = this.#inflightDestroys.get(leaseId);
    if (existing) {
      let abortPromises: Promise<void>[] = [];
      if (options.forceAbortSessions) {
        const lease = this.getLease(leaseId);
        const affectedSessions = this.#deps.sessions.markBySandboxLease(leaseId, "aborted");
        abortPromises = this.#fireSessionAborts(
          leaseId,
          lease?.target.sandboxId ?? "unknown",
          reason,
          affectedSessions,
        );
      }
      try {
        return await existing;
      } catch (error) {
        if (options.swallowErrors) {
          return { destroyed: false };
        }
        throw error;
      } finally {
        if (abortPromises.length > 0) {
          await waitWithTimeout(Promise.allSettled(abortPromises), ABORT_WAIT_TIMEOUT_MS);
        }
      }
    }

    const finalStatus = options.finalStatus ?? "destroyed";
    const run = (async (): Promise<{ readonly destroyed: boolean }> => {
      this.#liveDirectLeases.delete(leaseId);
      const lease = this.getLease(leaseId);
      if (!lease || lease.status === "destroyed" || lease.status === "failed") {
        return { destroyed: false };
      }
      if (lease.status === "destroying" && !options.forceAbortSessions) {
        return { destroyed: false };
      }

      const now = this.#now();
      const sessionEndStatus = options.forceAbortSessions ? "aborted" : "completed";
      const affectedSessions = this.#deps.sessions.markBySandboxLease(leaseId, sessionEndStatus);

      // 待機中の 503 遅延再試行ジョブを確実にキャンセルする
      await this.#cancelJobSafely(provisionRetryJobId(leaseId), lease, reason);

      this.#deps.sql.exec(
        `UPDATE sandbox_leases
         SET status = 'destroying', next_retry_at = NULL, updated_at = ?
         WHERE lease_id = ? AND status NOT IN ('destroyed', 'failed')`,
        now,
        leaseId,
      );

      // DO 退避・クラッシュ時にも破棄を取りこぼさないよう RPC 実行前に個別リカバリジョブを永続化
      await this.#scheduleDestroyRetryJob(lease, finalStatus, reason, now);

      // 強制中断時は全紐付けセッションへ先に abort({ session }) を発火し、待たずに RUNNER.destroy() で切断する
      const abortPromises = options.forceAbortSessions
        ? this.#fireSessionAborts(leaseId, lease.target.sandboxId, reason, affectedSessions)
        : [];

      try {
        await this.#destroyWithTimeout(lease.target);
      } catch (error) {
        const failedAt = this.#now();
        const nextRetryCount = this.#incrementDestroyRetryCount(leaseId, failedAt);
        console.error({
          event: "orchestrator.sandbox.destroy_failed",
          leaseId,
          sandboxId: lease.target.sandboxId,
          logicalSandboxId: lease.target.logicalSandboxId,
          role: lease.role,
          reason,
          retryCount: nextRetryCount,
          error: error instanceof Error ? error.message : String(error),
        });
        await this.#scheduleDestroyRetryJob(lease, finalStatus, reason, failedAt);
        if (abortPromises.length > 0) {
          await waitWithTimeout(Promise.allSettled(abortPromises), ABORT_WAIT_TIMEOUT_MS);
        }
        if (options.swallowErrors) {
          return { destroyed: false };
        }
        throw error;
      }

      const destroyedAt = this.#now();
      this.#deps.sql.exec(
        `UPDATE sandbox_leases SET status = ?, destroyed_at = ?, updated_at = ?
         WHERE lease_id = ? AND status = 'destroying'`,
        finalStatus,
        destroyedAt,
        destroyedAt,
        leaseId,
      );
      await this.#cancelJobSafely(destroyRetryJobId(leaseId), lease, reason);
      if (abortPromises.length > 0) {
        await waitWithTimeout(Promise.allSettled(abortPromises), ABORT_WAIT_TIMEOUT_MS);
      }
      console.info({
        event: "orchestrator.sandbox.destroyed",
        leaseId,
        sandboxId: lease.target.sandboxId,
        logicalSandboxId: lease.target.logicalSandboxId,
        role: lease.role,
        reason,
      });
      return { destroyed: true };
    })();

    this.#inflightDestroys.set(leaseId, run);
    const clear = () => {
      if (this.#inflightDestroys.get(leaseId) === run) {
        this.#inflightDestroys.delete(leaseId);
      }
    };
    run.then(clear, clear);
    return run;
  }

  /** 指定 runId・ロールのアクティブ Sandbox をすべて即座に破棄する（例: Step 2 終了直後の Main 破棄）。 */
  async releaseByRole(
    runId: string,
    role: SandboxLeaseRole,
    reason: SandboxDestroyReason,
    options: ReleaseSandboxOptions = {},
  ): Promise<void> {
    const leases = this.listActiveLeases(runId).filter((lease) => lease.role === role);
    await Promise.allSettled(
      leases.map((lease) =>
        this.release(lease.leaseId, reason, { swallowErrors: true, ...options }),
      ),
    );
  }

  /** 指定 runId の全アクティブ Sandbox（retry_scheduled 含む）を即座に破棄する。 */
  async releaseByRun(
    runId: string,
    reason: SandboxDestroyReason,
    options: ReleaseSandboxOptions = {},
  ): Promise<void> {
    const leases = this.listActiveLeases(runId);
    await Promise.allSettled(
      leases.map((lease) =>
        this.release(lease.leaseId, reason, { swallowErrors: true, ...options }),
      ),
    );
  }

  /** DO 内の全アクティブ Sandbox を並列破棄する（synchronize 割り込み・PR closed 時等）。 */
  async releaseAllActive(
    reason: SandboxDestroyReason,
    options: ReleaseSandboxOptions = {},
  ): Promise<void> {
    const leases = this.listActiveLeases();
    await Promise.allSettled(
      leases.map((lease) =>
        this.release(lease.leaseId, reason, { swallowErrors: true, ...options }),
      ),
    );
  }

  /** 503 / 起動タイムアウト遅延再試行ジョブ (`retrySandboxProvision`) のハンドラ。 */
  async handleProvisionRetryJob(leaseId: string): Promise<LifecycleJobOutcome> {
    const lease = this.getLease(leaseId);
    if (lease?.status !== "retry_scheduled") {
      return undefined;
    }

    const now = this.#now();
    if (now >= lease.expiresAt) {
      const timeoutMsg = "sandbox lifetime expired before provision retry succeeded";
      this.#deps.sql.exec(
        `UPDATE sandbox_leases SET last_error = ?, updated_at = ? WHERE lease_id = ?`,
        timeoutMsg,
        now,
        leaseId,
      );
      await this.release(leaseId, "ttl_expired", {
        forceAbortSessions: true,
        swallowErrors: true,
        finalStatus: "failed",
      });
      const expired = this.getLease(leaseId) ?? lease;
      await this.#deps.onProvisionFailed?.(expired, timeoutMsg);
      return undefined;
    }

    this.#deps.sql.exec(
      `UPDATE sandbox_leases SET status = 'provisioning', next_retry_at = NULL, updated_at = ?
       WHERE lease_id = ? AND status = 'retry_scheduled'`,
      now,
      leaseId,
    );

    try {
      const outcome = await this.#runProvisionAttempt(leaseId, {
        throwOnPermanentError: false,
        scheduleJobDirectly: false,
      });
      if (outcome.status === "ready") {
        await this.#deps.onProvisionReady?.(outcome.lease);
        return undefined;
      }
      return { rescheduleAt: outcome.nextRetryAt };
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      const latest = this.getLease(leaseId) ?? lease;
      await this.#deps.onProvisionFailed?.(latest, message);
      return undefined;
    }
  }

  /** 個別破棄リトライジョブ (`retrySandboxDestroy`) のハンドラ。 */
  async handleDestroyRetryJob(
    leaseId: string,
    finalStatus: "destroyed" | "failed" = "destroyed",
  ): Promise<LifecycleJobOutcome> {
    const inflight = this.#inflightDestroys.get(leaseId);
    if (inflight) {
      await waitWithTimeout(
        inflight.catch(() => undefined),
        this.#deps.getDestroyTimeoutMs(),
      );
      const afterWait = this.getLease(leaseId);
      if (afterWait?.status !== "destroying") {
        return undefined;
      }
      if (afterWait.destroyRetryCount > DESTROY_MAX_RETRIES) {
        return undefined;
      }
      const backoffMs =
        this.#deps.getDestroyRetryBaseDelayMs() * 2 ** Math.max(0, afterWait.destroyRetryCount - 1);
      return { rescheduleAt: this.#now() + backoffMs };
    }

    const lease = this.getLease(leaseId);
    if (lease?.status !== "destroying") {
      return undefined;
    }

    let outcome: LifecycleJobOutcome;
    const run = (async (): Promise<{ readonly destroyed: boolean }> => {
      try {
        await this.#destroyWithTimeout(lease.target);
        const now = this.#now();
        this.#deps.sql.exec(
          `UPDATE sandbox_leases SET status = ?, destroyed_at = ?, updated_at = ?
           WHERE lease_id = ? AND status = 'destroying'`,
          finalStatus,
          now,
          now,
          leaseId,
        );
        console.info({
          event: "orchestrator.sandbox.destroyed",
          leaseId,
          sandboxId: lease.target.sandboxId,
          logicalSandboxId: lease.target.logicalSandboxId,
          role: lease.role,
          reason: "retry_succeeded",
        });
        return { destroyed: true };
      } catch (error) {
        const now = this.#now();
        const retryCount = this.#incrementDestroyRetryCount(leaseId, now);
        console.error({
          event: "orchestrator.sandbox.destroy_failed",
          leaseId,
          sandboxId: lease.target.sandboxId,
          logicalSandboxId: lease.target.logicalSandboxId,
          role: lease.role,
          reason: "retry",
          retryCount,
          error: error instanceof Error ? error.message : String(error),
        });
        if (retryCount <= DESTROY_MAX_RETRIES) {
          const backoffMs =
            this.#deps.getDestroyRetryBaseDelayMs() * 2 ** Math.max(0, retryCount - 1);
          outcome = { rescheduleAt: now + backoffMs };
          return { destroyed: false };
        }

        // 最大リトライ到達後は Runner 側 sleepAfter の自動停止に委ねて収束する
        this.#deps.sql.exec(
          `UPDATE sandbox_leases SET status = ?, destroyed_at = ?, updated_at = ?
           WHERE lease_id = ? AND status = 'destroying'`,
          finalStatus,
          now,
          now,
          leaseId,
        );
        outcome = undefined;
        return { destroyed: false };
      }
    })();

    this.#inflightDestroys.set(leaseId, run);
    const clear = () => {
      if (this.#inflightDestroys.get(leaseId) === run) {
        this.#inflightDestroys.delete(leaseId);
      }
    };
    run.then(clear, clear);
    await run;
    return outcome;
  }

  /**
   * プール全体の TTL 超過・DO 退避後アイドル回収スイープ (`cleanupSandbox`)。
   * `'destroying'` は個別 `retrySandboxDestroy` が管理するため `minExpiresAt` 対象外とし、
   * 下限クランプにより 1ms 無限アラームループを構造的に防ぐ。
   */
  async handleCleanupSweepJob(): Promise<LifecycleJobOutcome> {
    const monitorable = this.#listMonitorableLeases();
    if (monitorable.length === 0) {
      return undefined;
    }

    const now = this.#now();
    const idleGraceMs = this.#deps.getIdleGraceMs();

    for (const lease of monitorable) {
      if (now >= lease.expiresAt) {
        const wasWaitingProvision =
          lease.status === "retry_scheduled" || lease.status === "provisioning";
        if (wasWaitingProvision) {
          const timeoutMsg = "sandbox lifetime expired while provisioning";
          this.#deps.sql.exec(
            `UPDATE sandbox_leases SET last_error = ?, updated_at = ? WHERE lease_id = ?`,
            timeoutMsg,
            now,
            lease.leaseId,
          );
          await this.release(lease.leaseId, "ttl_expired", {
            forceAbortSessions: true,
            swallowErrors: true,
            finalStatus: "failed",
          });
          const latest = this.getLease(lease.leaseId) ?? lease;
          await this.#deps.onProvisionFailed?.(latest, timeoutMsg);
        } else {
          await this.release(lease.leaseId, "ttl_expired", {
            forceAbortSessions: true,
            swallowErrors: true,
          });
        }
        continue;
      }

      if (lease.status === "provisioning") {
        if (!this.#inflightProvisions.has(lease.leaseId) && now >= lease.updatedAt + idleGraceMs) {
          const message = "sandbox provisioning was interrupted after DO recovery";
          this.#deps.sql.exec(
            `UPDATE sandbox_leases SET last_error = ?, updated_at = ? WHERE lease_id = ?`,
            message,
            now,
            lease.leaseId,
          );
          await this.release(lease.leaseId, "idle_after_recovery", {
            forceAbortSessions: true,
            swallowErrors: true,
            finalStatus: "failed",
          });
          const latest = this.getLease(lease.leaseId) ?? lease;
          await this.#deps.onProvisionFailed?.(latest, message);
        }
        continue;
      }

      if (lease.status !== "ready") {
        continue;
      }

      if (lease.ownerKind === "direct") {
        if (!this.#liveDirectLeases.has(lease.leaseId) && now >= lease.updatedAt + idleGraceMs) {
          await this.release(lease.leaseId, "idle_after_recovery", { swallowErrors: true });
        }
        continue;
      }

      // ownerKind === "session"
      if (
        this.#inflightInstalls.has(lease.leaseId) ||
        this.#deps.isAdmittingStart?.() ||
        this.#deps.isDeliveryDeferred?.(lease.leaseId)
      ) {
        continue;
      }
      const sessions = this.#deps.sessions.listActiveBySandboxLease(lease.leaseId);
      if (sessions.length === 0) {
        if (now >= lease.updatedAt + idleGraceMs) {
          await this.release(lease.leaseId, "idle_after_recovery", { swallowErrors: true });
        }
        continue;
      }
      let anyPending = false;
      for (const session of sessions) {
        if (await this.#deps.hasPendingSessionWork(session.conversationId)) {
          anyPending = true;
          break;
        }
      }
      const latestActivityAt = Math.max(lease.updatedAt, ...sessions.map((s) => s.updatedAt));
      if (
        !anyPending &&
        this.#now() >= latestActivityAt + idleGraceMs &&
        !this.#inflightInstalls.has(lease.leaseId) &&
        !this.#deps.isAdmittingStart?.()
      ) {
        await this.release(lease.leaseId, "idle_after_recovery", { swallowErrors: true });
      }
    }

    const remaining = this.#listMonitorableLeases();
    if (remaining.length === 0) {
      return undefined;
    }

    const afterNow = this.#now();
    const minExpiresAt = Math.min(...remaining.map((lease) => lease.expiresAt));
    const pollMs = Math.max(MIN_SWEEP_RESCHEDULE_MS, this.#deps.getCleanupPollMs());
    const nextCheckAt = Math.max(
      afterNow + MIN_SWEEP_RESCHEDULE_MS,
      Math.min(afterNow + pollMs, minExpiresAt),
    );
    return { rescheduleAt: nextCheckAt };
  }

  getLease(leaseId: string): SandboxLease | null {
    const row = this.#deps.sql
      .exec<SandboxLeaseRow>(
        `SELECT ${SANDBOX_LEASE_SELECT_COLUMNS}
         FROM sandbox_leases WHERE lease_id = ?`,
        leaseId,
      )
      .toArray()[0];
    return row ? mapSandboxLeaseRow(row) : null;
  }

  /** アクティブ（未破棄・未失敗）なリース一覧。`retry_scheduled` と `destroying` を含む。 */
  listActiveLeases(runId?: string): SandboxLease[] {
    const rows =
      runId !== undefined
        ? this.#deps.sql
            .exec<SandboxLeaseRow>(
              `SELECT ${SANDBOX_LEASE_SELECT_COLUMNS}
               FROM sandbox_leases
               WHERE run_id = ? AND status IN ('provisioning', 'retry_scheduled', 'ready', 'destroying')
               ORDER BY created_at ASC`,
              runId,
            )
            .toArray()
        : this.#deps.sql
            .exec<SandboxLeaseRow>(
              `SELECT ${SANDBOX_LEASE_SELECT_COLUMNS}
               FROM sandbox_leases
               WHERE status IN ('provisioning', 'retry_scheduled', 'ready', 'destroying')
               ORDER BY created_at ASC`,
            )
            .toArray();
    return rows.map(mapSandboxLeaseRow);
  }

  /** アクティブなコンテナ（起動待ち `retry_scheduled`・破棄中 `destroying` 含む）の件数を返す。 */
  activeContainerCount(runId?: string): number {
    const row =
      runId !== undefined
        ? this.#deps.sql
            .exec<{ count: number }>(
              `SELECT COUNT(*) AS count FROM sandbox_leases
               WHERE run_id = ? AND status IN ('provisioning', 'retry_scheduled', 'ready', 'destroying')`,
              runId,
            )
            .toArray()[0]
        : this.#deps.sql
            .exec<{ count: number }>(
              `SELECT COUNT(*) AS count FROM sandbox_leases
               WHERE status IN ('provisioning', 'retry_scheduled', 'ready', 'destroying')`,
            )
            .toArray()[0];
    return row?.count ?? 0;
  }

  /** Step 4〜5 遷移前ガード: アクティブコンテナ数が 0 でなければ例外を送出する。 */
  assertZeroActiveContainers(runId?: string): void {
    const active = this.listActiveLeases(runId);
    if (active.length > 0) {
      const summary = active
        .map((lease) => `${lease.roleSlug}(${lease.status}:${lease.target.sandboxId})`)
        .join(", ");
      throw new Error(
        `expected 0 active containers${runId ? ` for run "${runId}"` : ""}, found ${active.length}: ${summary}`,
      );
    }
  }

  async #runProvisionAttempt(
    leaseId: string,
    options: {
      readonly throwOnPermanentError: boolean;
      readonly scheduleJobDirectly?: boolean;
    },
  ): Promise<AcquireSandboxResult> {
    this.#inflightProvisions.add(leaseId);
    let checkoutToken = "";
    let checkoutBasicAuth = "";
    try {
      const lease = this.getLease(leaseId);
      if (lease?.status !== "provisioning") {
        throw new Error("sandbox lease was cancelled before provisioning");
      }

      const repoName = extractRepositoryName(lease.repository);
      checkoutToken = await this.#deps.getCheckoutToken(lease.installationId, repoName);
      checkoutBasicAuth = btoa(`x-access-token:${checkoutToken}`);
      const checkoutCmd = buildCheckoutCommand(lease.repository, lease.headSha);

      const checkoutResult = await this.#deps.runner.exec(lease.target, checkoutCmd, {
        egress: {
          profile: "checkout",
          repository: lease.repository,
          githubToken: checkoutToken,
          resetContainer: true,
        },
      });
      if (checkoutResult.timedOut || checkoutResult.exitCode !== 0) {
        const rawOutput = [checkoutResult.stderr, checkoutResult.stdout].filter(Boolean).join("\n");
        const detail = redactSecrets(rawOutput, [checkoutToken, checkoutBasicAuth]).trim();
        const verb = checkoutResult.timedOut
          ? "timed out while checking out"
          : "failed to checkout";
        throw new SandboxCommandError(
          `${verb} ${lease.repository}@${lease.headSha} (exit ${checkoutResult.exitCode})${detail ? `: ${detail}` : ""}`,
        );
      }

      const afterCheckout = this.getLease(leaseId);
      if (afterCheckout?.status !== "provisioning") {
        throw new Error("sandbox was destroyed while checking out target");
      }

      let testCommands: readonly string[] = [];
      let installState: SandboxInstallState;

      if (lease.executionMode === "static_only") {
        installState = "skipped";
      } else if (lease.installMode === "eager") {
        this.#deps.sql.exec(
          `UPDATE sandbox_leases SET install_state = 'installing', updated_at = ?
           WHERE lease_id = ? AND status = 'provisioning'`,
          this.#now(),
          leaseId,
        );
        const installSandbox = bindSandbox(this.#deps.runner, lease.target, {
          egress: { profile: "install" },
        });
        const detection = await setupProject(installSandbox);
        testCommands = detection.testCommands;
        installState = detection.detected ? "installed" : "skipped";
      } else {
        // Lazy Install: ネットワーク通信・インストールを実行せず読取専用 inspectProject のみ行う
        const detection = await inspectProject(bindSandbox(this.#deps.runner, lease.target));
        testCommands = detection.testCommands;
        installState = detection.detected ? "pending" : "skipped";
      }

      const latest = this.getLease(leaseId);
      if (latest?.status !== "provisioning") {
        throw new Error("sandbox was destroyed while preparing target");
      }

      const readyNow = this.#now();
      const readyExpiresAt = readyNow + this.#deps.getMaxLifetimeMs();
      this.#deps.sql.exec(
        `UPDATE sandbox_leases
         SET status = 'ready',
             install_state = ?,
             test_commands_json = ?,
             next_retry_at = NULL,
             last_error = NULL,
             expires_at = ?,
             updated_at = ?
         WHERE lease_id = ? AND status = 'provisioning'`,
        installState,
        JSON.stringify(testCommands),
        readyExpiresAt,
        readyNow,
        leaseId,
      );
      await this.#ensureCleanupSweepScheduled(readyExpiresAt);

      const readyLease = this.getLease(leaseId);
      if (readyLease?.status !== "ready") {
        throw new Error("sandbox was destroyed while finalizing ready state");
      }
      return { status: "ready", lease: readyLease };
    } catch (error) {
      const rawMessage = error instanceof Error ? error.message : String(error);
      const redactedMessage = redactSecrets(rawMessage, [checkoutToken, checkoutBasicAuth]);
      const transient = parseSandboxTransientError(error);
      const current = this.getLease(leaseId);

      if (transient !== null && current !== null && current.status === "provisioning") {
        const delays = this.#deps.getProvisionRetryDelaysMs();
        if (current.retryCount < delays.length) {
          const delayMs = computeProvisionRetryDelayMs(current.retryCount, {
            baseDelaysMs: delays,
            random: this.#deps.random,
            retryAfterMs: transient.retryAfterMs,
          });
          const retryNow = this.#now();
          const nextRetryAt = retryNow + delayMs;
          const nextRetryCount = current.retryCount + 1;
          this.#deps.sql.exec(
            `UPDATE sandbox_leases
             SET status = 'retry_scheduled',
                 retry_count = ?,
                 next_retry_at = ?,
                 last_error = ?,
                 updated_at = ?
             WHERE lease_id = ? AND status = 'provisioning'`,
            nextRetryCount,
            nextRetryAt,
            redactedMessage,
            retryNow,
            leaseId,
          );
          if (options.scheduleJobDirectly !== false) {
            await this.#deps.jobs.push({
              id: provisionRetryJobId(leaseId),
              fn: SANDBOX_PROVISION_RETRY_JOB_FN,
              time: nextRetryAt,
              payload: { leaseId, generation: current.generation },
              retry: { maxAttempts: 1 },
              singleflight: true,
              hungTimeoutSeconds: SANDBOX_PROVISION_HUNG_TIMEOUT_SECONDS,
            });
          }
          console.warn({
            event: "orchestrator.sandbox.provision_retry_scheduled",
            leaseId,
            sandboxId: current.target.sandboxId,
            logicalSandboxId: current.target.logicalSandboxId,
            role: current.role,
            code: transient.code,
            reason: transient.reason,
            retryCount: nextRetryCount,
            delayMs,
            nextRetryAt,
          });
          const scheduled = this.getLease(leaseId);
          if (!scheduled) {
            throw new Error("sandbox lease disappeared while scheduling retry");
          }
          return { status: "retry_scheduled", lease: scheduled, nextRetryAt };
        }
      }

      // 恒久エラーまたは 503 バックオフ上限超過: 失敗記録＋コンテナ破棄
      if (current && current.status !== "destroyed" && current.status !== "failed") {
        this.#deps.sql.exec(
          `UPDATE sandbox_leases SET last_error = ?, updated_at = ? WHERE lease_id = ?`,
          redactedMessage,
          this.#now(),
          leaseId,
        );
        await this.release(leaseId, "setup_failed", {
          swallowErrors: true,
          finalStatus: "failed",
        });
      }
      if (options.throwOnPermanentError || transient !== null) {
        throw new Error(redactedMessage);
      }
      throw error;
    } finally {
      this.#inflightProvisions.delete(leaseId);
    }
  }

  #listMonitorableLeases(): SandboxLease[] {
    return this.#deps.sql
      .exec<SandboxLeaseRow>(
        `SELECT ${SANDBOX_LEASE_SELECT_COLUMNS}
         FROM sandbox_leases
         WHERE status IN ('provisioning', 'retry_scheduled', 'ready')
         ORDER BY expires_at ASC`,
      )
      .toArray()
      .map(mapSandboxLeaseRow);
  }

  #incrementDestroyRetryCount(leaseId: string, now: number): number {
    this.#deps.sql.exec(
      `UPDATE sandbox_leases
       SET destroy_retry_count = destroy_retry_count + 1, updated_at = ?
       WHERE lease_id = ? AND status = 'destroying'`,
      now,
      leaseId,
    );
    const row = this.#deps.sql
      .exec<{ destroy_retry_count: number }>(
        "SELECT destroy_retry_count FROM sandbox_leases WHERE lease_id = ?",
        leaseId,
      )
      .toArray()[0];
    return row?.destroy_retry_count ?? 1;
  }

  async #scheduleDestroyRetryJob(
    lease: SandboxLease,
    finalStatus: "destroyed" | "failed",
    reason: SandboxDestroyReason,
    now: number,
  ): Promise<void> {
    try {
      await this.#deps.jobs.push({
        id: destroyRetryJobId(lease.leaseId),
        fn: SANDBOX_DESTROY_RETRY_JOB_FN,
        time: now + this.#deps.getDestroyRetryBaseDelayMs(),
        payload: { leaseId: lease.leaseId, finalStatus },
        retry: { maxAttempts: 1 },
        singleflight: true,
        hungTimeoutSeconds: SANDBOX_CLEANUP_HUNG_TIMEOUT_SECONDS,
      });
    } catch (scheduleError) {
      console.error({
        event: "orchestrator.sandbox.cleanup_error",
        leaseId: lease.leaseId,
        sandboxId: lease.target.sandboxId,
        logicalSandboxId: lease.target.logicalSandboxId,
        reason,
        error: scheduleError instanceof Error ? scheduleError.message : String(scheduleError),
      });
    }
  }

  #fireSessionAborts(
    leaseId: string,
    sandboxId: string,
    reason: SandboxDestroyReason,
    sessions: readonly SessionLease[],
  ): Promise<void>[] {
    return sessions.map((session) =>
      this.#deps.abortSession(session.conversationId).catch((error: unknown) => {
        console.error({
          event: "orchestrator.sandbox.abort_error",
          leaseId,
          conversationId: session.conversationId,
          sandboxId,
          reason,
          error: error instanceof Error ? error.message : String(error),
        });
      }),
    );
  }

  async #ensureCleanupSweepScheduled(expiresAt: number): Promise<void> {
    const now = this.#now();
    const pollMs = Math.max(MIN_SWEEP_RESCHEDULE_MS, this.#deps.getCleanupPollMs());
    const desiredTime = Math.max(now + MIN_SWEEP_RESCHEDULE_MS, Math.min(now + pollMs, expiresAt));
    const existing = this.#deps.jobs.get(SANDBOX_CLEANUP_JOB_ID);
    if (existing && existing.time <= desiredTime) {
      return;
    }
    try {
      await this.#deps.jobs.push({
        id: SANDBOX_CLEANUP_JOB_ID,
        fn: SANDBOX_CLEANUP_JOB_FN,
        time: desiredTime,
        payload: {},
        retry: { maxAttempts: 1 },
        singleflight: true,
        hungTimeoutSeconds: SANDBOX_CLEANUP_HUNG_TIMEOUT_SECONDS,
      });
    } catch (error) {
      console.error({
        event: "orchestrator.sandbox.cleanup_error",
        reason: "schedule_sweep",
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  async #cancelJobSafely(
    jobId: string,
    lease: SandboxLease,
    reason: SandboxDestroyReason,
  ): Promise<void> {
    try {
      await this.#deps.jobs.cancel(jobId);
    } catch (error) {
      console.error({
        event: "orchestrator.sandbox.cleanup_error",
        leaseId: lease.leaseId,
        jobId,
        sandboxId: lease.target.sandboxId,
        reason,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  async #destroyWithTimeout(target: SandboxTarget): Promise<void> {
    const timeoutMs = this.#deps.getDestroyTimeoutMs();
    const destroyPromise = this.#deps.runner.destroy(target);
    // タイムアウト後に遅れて reject された場合の unhandled rejection を防ぐ
    destroyPromise.catch(() => {});

    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        destroyPromise,
        new Promise<never>((_resolve, reject) => {
          timer = setTimeout(() => {
            reject(new Error(`sandbox destroy RPC timed out after ${timeoutMs}ms`));
          }, timeoutMs);
        }),
      ]);
    } finally {
      if (timer !== undefined) {
        clearTimeout(timer);
      }
    }
  }

  #allocateSeq(): number {
    this.#deps.sql.exec("INSERT OR IGNORE INTO sandbox_seq (id, next_seq) VALUES (1, 1)");
    const row = this.#deps.sql
      .exec<{ next_seq: number }>("SELECT next_seq FROM sandbox_seq WHERE id = 1")
      .toArray()[0];
    const seq = row?.next_seq ?? 1;
    this.#deps.sql.exec("UPDATE sandbox_seq SET next_seq = ? WHERE id = 1", seq + 1);
    return seq;
  }

  #now(): number {
    return (this.#deps.now ?? Date.now)();
  }
}

function mapSandboxLeaseRow(row: SandboxLeaseRow): SandboxLease {
  return {
    leaseId: row.lease_id,
    runId: row.run_id,
    generation: row.generation,
    role: row.role,
    roleSlug: row.role_slug,
    seq: row.seq,
    target: {
      sandboxId: row.sandbox_id,
      logicalSandboxId: row.logical_sandbox_id,
    },
    repository: row.repository,
    pullNumber: row.pull_number,
    headSha: row.head_sha,
    installationId: row.installation_id,
    ownerKind: row.owner_kind,
    executionMode: row.execution_mode,
    installMode: row.install_mode,
    installState: row.install_state,
    status: row.status,
    testCommands: parseStringArray(row.test_commands_json),
    retryCount: row.retry_count,
    nextRetryAt: row.next_retry_at,
    destroyRetryCount: row.destroy_retry_count,
    lastError: row.last_error,
    expiresAt: row.expires_at,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    destroyedAt: row.destroyed_at,
  };
}

function parseStringArray(raw: string): string[] {
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) {
      return [];
    }
    return parsed.filter((item): item is string => typeof item === "string");
  } catch {
    return [];
  }
}

function extractRepositoryName(fullRepository: string): string {
  const slashIndex = fullRepository.indexOf("/");
  if (slashIndex === -1 || slashIndex === fullRepository.length - 1) {
    throw new Error(`invalid repository: ${fullRepository}`);
  }
  return fullRepository.slice(slashIndex + 1);
}

async function waitWithTimeout(promise: Promise<unknown>, timeoutMs: number): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      promise,
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, timeoutMs);
      }),
    ]);
  } finally {
    if (timer !== undefined) {
      clearTimeout(timer);
    }
  }
}

function redactSecrets(input: string, secrets: readonly string[]): string {
  let output = input;
  for (const secret of secrets) {
    if (secret.length > 0) {
      output = output.replaceAll(secret, "[REDACTED]");
    }
  }
  return output;
}
