import { DurableObject } from "cloudflare:workers";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { MutableModels } from "@earendil-works/pi-ai";
import { createRegistry, Harness } from "@earendil-works/pi-durable";
import { createPullRequestClient, issueInstallationToken } from "@repo/github";
import {
  type AgentRole,
  createReviewExtension,
  createReviewModels,
  type GitHubReadPort,
  type GitHubWritePort,
  type HarnessPorts,
  parseModelRef,
  type SandboxExecutionMode,
  type SandboxInstallMode,
  type SandboxLeaseExecutionMode,
  type SandboxLeaseRole,
  type SandboxService,
  selectToolsForRole,
  type ToolInvocationContext,
} from "@repo/harness";
import { PiHarness, type PiOperationResult, type PiReceipt } from "agents/harness/pi";
import { Lifecycle, type LifecycleJobContext, type LifecycleJobOutcome } from "agents/lifecycle";

import { type CredentialVault, VAULT_INSTANCE_NAME } from "./credential-vault.js";
import { type RecordedFinding, SqlFindingsStore } from "./findings-store.js";
import {
  type AcquireSandboxOptions,
  type AcquireSandboxResult,
  DEFAULT_DESTROY_RETRY_BASE_DELAY_MS,
  DEFAULT_PROVISION_RETRY_DELAYS_MS,
  DEFAULT_SANDBOX_CLEANUP_POLL_MS,
  DEFAULT_SANDBOX_DESTROY_TIMEOUT_MS,
  DEFAULT_SANDBOX_IDLE_GRACE_MS,
  DEFAULT_SANDBOX_MAX_LIFETIME_MS,
  SANDBOX_CLEANUP_JOB_FN,
  SANDBOX_DESTROY_RETRY_JOB_FN,
  SANDBOX_PROVISION_RETRY_JOB_FN,
  type SandboxDestroyReason,
  type SandboxLease,
  SandboxPool,
} from "./sandbox-pool.js";
import { SessionLeaseStore } from "./session-leases.js";
import { vaultCredentials } from "./vault-credentials.js";

/** `REVIEW_MODEL` が未設定のときに使うモデル。 */
export const DEFAULT_REVIEW_MODEL = "openai/gpt-6-sol";

const ABORT_WAIT_TIMEOUT_MS = 10_000;
const DEFERRED_POLL_FALLBACK_MS = 100;

export interface OrchestratorEnv {
  readonly VAULT: DurableObjectNamespace<CredentialVault>;
  readonly RUNNER: SandboxService;
  readonly GITHUB_APP_ID: string;
  readonly GITHUB_APP_PRIVATE_KEY: string;
  /** `<provider>/<model id>` 形式。 */
  readonly REVIEW_MODEL?: string;
  readonly GEMINI_API_KEY?: string;
  readonly ANTHROPIC_API_KEY?: string;
  readonly OPENCODE_API_KEY?: string;
  readonly OPENROUTER_API_KEY?: string;
}

export interface ReviewRequest {
  /** webhook の delivery id。同じ id の再送は同じレビュー実行として扱う。 */
  readonly deliveryId: string;
  /** `owner/name` 形式。 */
  readonly repository: string;
  readonly pullNumber: number;
  readonly headSha: string;
  /** GitHub App の installation id。 */
  readonly installationId?: number;
  /** 既定: `"eager"`（既存単発フロー互換）。CI 通過済み PR では `"lazy"` を指定する。 */
  readonly installMode?: SandboxInstallMode;
  /** 既定: `"full"`。外部フォーク PR / `ci_script_hazard` では `"static_only"` を指定する。 */
  readonly executionMode?: SandboxLeaseExecutionMode;
}

export interface CreateAgentSessionOptions {
  readonly runId: string;
  readonly operationId: string;
  readonly generation: number;
  readonly role: AgentRole;
  readonly sandboxLeaseId: string | null;
  readonly executionMode: SandboxExecutionMode;
  readonly prompt: string;
}

interface ReviewTarget {
  readonly repository: string;
  readonly pullNumber: number;
  readonly headSha: string;
  readonly installationId: number;
}

type DeliveryStatus = "deferred" | "submitted" | "failed";

interface DeliveryRecord {
  readonly deliveryId: string;
  readonly runId: string | null;
  readonly conversationId: string | null;
  readonly leaseId: string | null;
  readonly role: AgentRole | null;
  readonly executionMode: SandboxExecutionMode | null;
  readonly installMode: SandboxInstallMode | null;
  readonly repository: string | null;
  readonly pullNumber: number | null;
  readonly headSha: string | null;
  readonly installationId: number | null;
  readonly status: DeliveryStatus;
  readonly lastError: string | null;
}

const SAFE_REPOSITORY = /^[A-Za-z0-9][A-Za-z0-9_.-]*\/[A-Za-z0-9][A-Za-z0-9_.-]*$/;
const SAFE_REF = /^[A-Za-z0-9][A-Za-z0-9_.-]*$/;

/**
 * PR 単位のレビューを担う Durable Object。
 *
 * - 各 Agent（Main / Verifier / Synthesis）は `pi.createConversation` で独立会話を作成し、
 *   役割・実行モードに応じてツール権限を機械的に分離する（GitHub 書込ツールは完全剥奪）。
 * - すべてのツール実行は `ToolExecutionApi.conversationId` から `session_leases` → `sandbox_leases`
 *   へ動的ルーティングする（固定クロージャおよび `#runningOperation()` は廃止）。
 * - アラームは Lifecycle が所有するので、このクラスで `alarm()` を定義してはいけない。
 */
export class ReviewOrchestrator extends DurableObject<OrchestratorEnv> {
  readonly #findings = new SqlFindingsStore(this.ctx.storage.sql);
  readonly #sessions = new SessionLeaseStore(this.ctx.storage.sql);
  readonly #registry = createRegistry();
  readonly #inflightStarts = new Map<string, Promise<PiReceipt>>();
  readonly #deferredWaiters = new Map<string, Set<() => void>>();
  #admittingStarts = 0;
  #sandboxPool: SandboxPool | null = null;

  readonly harness = new PiHarness({
    harness: ({ storage, context }) => {
      this.#registry.install(createReviewExtension((invCtx) => this.resolvePorts(invCtx)));
      return Harness.open(
        storage,
        { models: this.createModels(), registry: this.#registry },
        context,
      );
    },
    defaults: { model: parseModelRef(this.env.REVIEW_MODEL ?? DEFAULT_REVIEW_MODEL) },
  });

  readonly lifecycle = Lifecycle.install(this).use(this.harness);

  constructor(ctx: DurableObjectState, env: OrchestratorEnv) {
    super(ctx, env);
    this.#ensureSchema();
  }

  /** レビューを開始する。503 / 起動タイムアウト時は即失敗せず `Lifecycle.jobs` で遅延再試行する。 */
  async start(request: ReviewRequest): Promise<PiReceipt> {
    if (!SAFE_REPOSITORY.test(request.repository) || request.repository.includes("..")) {
      throw new Error(`invalid repository: ${request.repository}`);
    }
    if (!SAFE_REF.test(request.headSha) || request.headSha.includes("..")) {
      throw new Error(`invalid headSha: ${request.headSha}`);
    }
    this.#ensureSchema();

    // すでに受理済みの deliveryId の再送では、サンドボックスを再起動せずに重複結果を返す
    const existing = this.#getDelivery(request.deliveryId);
    if (existing) {
      return this.#duplicateReceiptFor(existing);
    }

    // 同じ deliveryId がセットアップ中に並行到着した場合は先行処理の完了を待ってから判定する
    while (true) {
      const existingInflight = this.#inflightStarts.get(request.deliveryId);
      if (!existingInflight) {
        break;
      }
      try {
        await existingInflight;
      } catch {
        // 先行するセットアップ失敗時は後続リクエストで再試行する
      }
      const afterWait = this.#getDelivery(request.deliveryId);
      if (afterWait) {
        return this.#duplicateReceiptFor(afterWait);
      }
    }

    this.#admittingStarts += 1;
    const startPromise = (async (): Promise<PiReceipt> => {
      try {
        this.#ensureSchema();
        this.#saveTarget(request);
        const target = this.#requireTarget();
        const role: AgentRole = "main";
        const executionMode: SandboxLeaseExecutionMode = request.executionMode ?? "full";
        const installMode: SandboxInstallMode = request.installMode ?? "eager";

        // 恒久的なチェックアウト・インストール失敗時に未使用の Pi 会話をリークさせないよう、
        // 先に Sandbox を確保（または 503 遅延再試行を予約）してから会話を作成する。
        const acquired = await this.#pool().acquire({
          runId: request.deliveryId,
          generation: 1,
          role: "main",
          roleSlug: "main",
          repository: target.repository,
          pullNumber: target.pullNumber,
          headSha: target.headSha,
          installationId: target.installationId,
          ownerKind: "session",
          executionMode,
          installMode,
        });

        if (acquired.status === "retry_scheduled") {
          const conversationId = await this.#createConversationForRole(role, executionMode);
          if (this.#pool().getLease(acquired.lease.leaseId)?.status !== "retry_scheduled") {
            throw new Error("sandbox lease was cancelled while deferring delivery");
          }
          this.#recordDelivery({
            deliveryId: request.deliveryId,
            runId: acquired.lease.runId,
            conversationId,
            leaseId: acquired.lease.leaseId,
            role,
            executionMode,
            installMode,
            repository: target.repository,
            pullNumber: target.pullNumber,
            headSha: target.headSha,
            installationId: target.installationId,
            status: "deferred",
            lastError: acquired.lease.lastError,
          });
          return {
            operationId: request.deliveryId,
            session: conversationId,
            accepted: true,
          };
        }

        const lease = acquired.lease;
        const conversationId = await this.#createConversationForRole(role, executionMode);
        if (this.#pool().getLease(lease.leaseId)?.status !== "ready") {
          throw new Error("sandbox was destroyed while creating review session");
        }
        this.#sessions.register({
          conversationId,
          runId: lease.runId,
          operationId: request.deliveryId,
          generation: lease.generation,
          role,
          sandboxLeaseId: lease.leaseId,
          executionMode,
        });

        let receipt: PiReceipt;
        try {
          receipt = await this.harness.submit(buildReviewPrompt(request, lease.testCommands), {
            session: conversationId,
            operationId: request.deliveryId,
          });
        } catch (error) {
          this.#sessions.markAborted(conversationId);
          await this.#pool().release(lease.leaseId, "setup_failed", {
            swallowErrors: true,
            finalStatus: "failed",
          });
          throw error;
        }
        this.#recordDelivery({
          deliveryId: request.deliveryId,
          runId: lease.runId,
          conversationId,
          leaseId: lease.leaseId,
          role,
          executionMode,
          installMode,
          repository: target.repository,
          pullNumber: target.pullNumber,
          headSha: target.headSha,
          installationId: target.installationId,
          status: "submitted",
          lastError: null,
        });
        if (receipt.accepted) {
          this.#watchOperationCompletion(conversationId, receipt.operationId, lease.leaseId);
        } else {
          this.#sessions.markCompleted(conversationId);
          this.ctx.waitUntil(
            this.#pool().release(lease.leaseId, "review_completed", { swallowErrors: true }),
          );
        }
        return receipt;
      } finally {
        this.#admittingStarts -= 1;
      }
    })();

    this.#inflightStarts.set(request.deliveryId, startPromise);
    const clearInflightStart = () => {
      if (this.#inflightStarts.get(request.deliveryId) === startPromise) {
        this.#inflightStarts.delete(request.deliveryId);
      }
    };
    startPromise.then(clearInflightStart, clearInflightStart);
    return startPromise;
  }

  /** レビュー実行の完了を待ち（503 遅延再試行中なら復帰まで待機）、破棄を反映したうえで結果を返す。 */
  async result(deliveryId: string): Promise<PiOperationResult> {
    this.#ensureSchema();
    let delivery = this.#getDelivery(deliveryId);
    if (!delivery) {
      return this.harness.wait(deliveryId);
    }

    while (delivery.status === "deferred") {
      await this.#waitForDeferredTransition(deliveryId);
      const refreshed = this.#getDelivery(deliveryId);
      if (!refreshed) {
        return {
          operationId: deliveryId,
          session: delivery.conversationId ?? "",
          status: "unanswered",
          reason: "delivery record disappeared",
        };
      }
      delivery = refreshed;
    }

    if (delivery.status === "failed") {
      return {
        operationId: deliveryId,
        session: delivery.conversationId ?? "",
        status: "unanswered",
        reason: delivery.lastError ?? "sandbox provision failed",
      };
    }

    if (delivery.conversationId === null) {
      return this.harness.wait(deliveryId);
    }
    const conversationId = delivery.conversationId;

    const outcome = await this.harness.wait(deliveryId, { session: conversationId });
    this.#sessions.markCompleted(conversationId);
    if (delivery.leaseId !== null) {
      await this.#pool().release(delivery.leaseId, "review_completed", { swallowErrors: true });
    }
    return outcome;
  }

  /** あるレビュー実行（または個別 Agent 操作）で報告された指摘を返す。 */
  async findings(operationId: string): Promise<RecordedFinding[]> {
    return this.#findings.list(operationId);
  }

  /** マルチ Agent 向けに独立 Sandbox を 1 基確保する（既定 `installMode: "lazy"`）。 */
  async acquireAgentSandbox(options: AcquireSandboxOptions): Promise<AcquireSandboxResult> {
    this.#ensureSchema();
    this.#saveTarget({
      deliveryId: options.runId,
      repository: options.repository,
      pullNumber: options.pullNumber,
      headSha: options.headSha,
      installationId: options.installationId,
    });
    return this.#pool().acquire(options);
  }

  /**
   * 役割と実行モードでツール権限を機械的に分離した独立 Pi セッションを作成し、
   * `session_leases` へ紐づけたうえでプロンプトを投入する。
   */
  async createAgentSession(options: CreateAgentSessionOptions): Promise<PiReceipt> {
    this.#ensureSchema();
    if (options.executionMode === "no_sandbox" && options.sandboxLeaseId !== null) {
      throw new RangeError('executionMode "no_sandbox" cannot bind a sandboxLeaseId');
    }
    if (options.executionMode !== "no_sandbox" && options.sandboxLeaseId === null) {
      throw new RangeError(`executionMode "${options.executionMode}" requires a sandboxLeaseId`);
    }
    if (
      options.sandboxLeaseId !== null &&
      this.#pool().getLease(options.sandboxLeaseId)?.status !== "ready"
    ) {
      throw new Error("sandbox lease is not ready for agent session");
    }

    this.#admittingStarts += 1;
    try {
      const conversationId = await this.#createConversationForRole(
        options.role,
        options.executionMode,
      );
      if (
        options.sandboxLeaseId !== null &&
        this.#pool().getLease(options.sandboxLeaseId)?.status !== "ready"
      ) {
        throw new Error("sandbox lease was released while creating agent session");
      }
      this.#sessions.register({
        conversationId,
        runId: options.runId,
        operationId: options.operationId,
        generation: options.generation,
        role: options.role,
        sandboxLeaseId: options.sandboxLeaseId,
        executionMode: options.executionMode,
      });
      try {
        return await this.harness.submit(options.prompt, {
          session: conversationId,
          operationId: options.operationId,
        });
      } catch (error) {
        this.#sessions.markAborted(conversationId);
        throw error;
      }
    } finally {
      this.#admittingStarts -= 1;
    }
  }

  /** 指定の独立 Agent セッションの完了を待ち、セッションリースを完了状態にする。 */
  async waitAgentSession(conversationId: string, operationId: string): Promise<PiOperationResult> {
    const outcome = await this.harness.wait(operationId, { session: conversationId });
    this.#sessions.markCompleted(conversationId);
    return outcome;
  }

  /** 指定の Sandbox リースを即座に破棄する（Step 3 完了 Verifier 個体の順次即破棄等に利用）。 */
  async releaseSandbox(
    leaseId: string,
    reason: SandboxDestroyReason = "stage_completed",
  ): Promise<{ readonly destroyed: boolean }> {
    this.#ensureSchema();
    return this.#pool().release(leaseId, reason, { swallowErrors: true });
  }

  /** 指定 runId・ロールのアクティブ Sandbox を即座に破棄する（Step 2 終了直後の Main 即破棄等）。 */
  async releaseRunSandboxesByRole(
    runId: string,
    role: SandboxLeaseRole,
    reason: SandboxDestroyReason = "stage_completed",
  ): Promise<void> {
    this.#ensureSchema();
    await this.#pool().releaseByRole(runId, role, reason, { swallowErrors: true });
  }

  /** アクティブなコンテナ数（`retry_scheduled` / `destroying` 含む）を返す。Step 4〜5 は 0 を保つ。 */
  async activeContainerCount(runId?: string): Promise<number> {
    this.#ensureSchema();
    return this.#pool().activeContainerCount(runId);
  }

  /**
   * 全アクティブセッションを中断し、全アクティブ Sandbox を並列破棄する。
   * `this.harness.abort()` は `ROOT_SESSION` のみ対象のため、全 `session_leases` へ
   * `abort({ session })` を発火 → 先に `RUNNER.destroy()` で実行中 RPC を切断 → 上限付き完了待ちの順を守る。
   */
  async abortAndReleaseAll(reason: SandboxDestroyReason = "superseded"): Promise<void> {
    this.#ensureSchema();
    const activeSessions = this.#sessions.listAllActive();
    for (const session of activeSessions) {
      this.#sessions.markAborted(session.conversationId);
    }

    const deferredRows = this.ctx.storage.sql
      .exec<{ delivery_id: string }>(
        "SELECT delivery_id FROM review_deliveries WHERE status = 'deferred'",
      )
      .toArray();
    const now = Date.now();
    for (const row of deferredRows) {
      this.ctx.storage.sql.exec(
        `UPDATE review_deliveries SET status = 'failed', last_error = ?, updated_at = ?
         WHERE delivery_id = ? AND status = 'deferred'`,
        `cancelled (${reason})`,
        now,
        row.delivery_id,
      );
      this.#notifyDeferredWaiters(row.delivery_id);
    }

    const abortPromises = activeSessions.map((session) =>
      this.harness.abort({ session: session.conversationId }).catch((error: unknown) => {
        console.error({
          event: "orchestrator.sandbox.abort_error",
          conversationId: session.conversationId,
          reason,
          error: error instanceof Error ? error.message : String(error),
        });
      }),
    );

    await this.#pool().releaseAllActive(reason, { forceAbortSessions: true, swallowErrors: true });
    if (abortPromises.length > 0) {
      await waitWithTimeout(Promise.allSettled(abortPromises), ABORT_WAIT_TIMEOUT_MS);
    }
  }

  /**
   * Lifecycle が管理するホストジョブのディスパッチ入口。
   * - `retrySandboxProvision`: コンテナ上限枯渇 (503) / 起動タイムアウトの遅延再試行
   * - `retrySandboxDestroy`: 破棄 RPC 一時失敗時の指数バックオフ再試行
   * - `cleanupSandbox`: プール全体の TTL 超過強制破棄と DO 退避後アイドル回収
   */
  async onJob(context: LifecycleJobContext): Promise<LifecycleJobOutcome> {
    try {
      this.#ensureSchema();
      if (context.job.fn === SANDBOX_PROVISION_RETRY_JOB_FN) {
        const payload = parseLeaseJobPayload(context.job.payload);
        if (!payload) {
          return undefined;
        }
        return await this.#pool().handleProvisionRetryJob(payload.leaseId);
      }

      if (context.job.fn === SANDBOX_DESTROY_RETRY_JOB_FN) {
        const payload = parseLeaseJobPayload(context.job.payload);
        if (!payload) {
          return undefined;
        }
        return await this.#pool().handleDestroyRetryJob(
          payload.leaseId,
          payload.finalStatus ?? "destroyed",
        );
      }

      if (context.job.fn === SANDBOX_CLEANUP_JOB_FN) {
        return await this.#pool().handleCleanupSweepJob();
      }

      return undefined;
    } catch (error) {
      // Lifecycle のホスト onJob は未捕捉例外でジョブが消失するため、必ず捕捉して再スケジュールする
      console.error({
        event: "orchestrator.sandbox.job_error",
        jobId: context.job.id,
        fn: context.job.fn,
        error: error instanceof Error ? error.message : String(error),
      });
      return { rescheduleAt: Date.now() + this.sandboxDestroyRetryBaseDelayMs() };
    }
  }

  /** テストでサンドボックス最大生存時間を差し替えるための継ぎ目。 */
  protected sandboxMaxLifetimeMs(): number {
    return DEFAULT_SANDBOX_MAX_LIFETIME_MS;
  }

  /** テストでアイドル回収ポーリング間隔を差し替えるための継ぎ目。 */
  protected sandboxCleanupPollMs(): number {
    return DEFAULT_SANDBOX_CLEANUP_POLL_MS;
  }

  /** テストで破棄失敗時のリトライ基準待機時間を差し替えるための継ぎ目。 */
  protected sandboxDestroyRetryBaseDelayMs(): number {
    return DEFAULT_DESTROY_RETRY_BASE_DELAY_MS;
  }

  /** テストで破棄 RPC の待機上限を差し替えるための継ぎ目。 */
  protected sandboxDestroyTimeoutMs(): number {
    return DEFAULT_SANDBOX_DESTROY_TIMEOUT_MS;
  }

  /** テストで 503 / 起動タイムアウト遅延再試行のバックオフ列を差し替えるための継ぎ目。 */
  protected sandboxProvisionRetryDelaysMs(): readonly number[] {
    return DEFAULT_PROVISION_RETRY_DELAYS_MS;
  }

  /** テストでジッター乱数を決定論的に差し替えるための継ぎ目。 */
  protected sandboxJitterRandom(): number {
    return Math.random();
  }

  /** テストで DO 退避後アイドル回収の猶予時間を差し替えるための継ぎ目。 */
  protected sandboxIdleGraceMs(): number {
    return DEFAULT_SANDBOX_IDLE_GRACE_MS;
  }

  /** テストで擬似モデルに差し替えるための継ぎ目。 */
  protected createModels(): MutableModels {
    const env = this.env as unknown as Record<string, string | undefined>;
    return createReviewModels({
      credentials: vaultCredentials(this.env.VAULT.getByName(VAULT_INSTANCE_NAME)),
      env: (name) => env[name],
    });
  }

  /**
   * ツール実行時に `ToolExecutionApi.conversationId` から `session_leases` → `sandbox_leases` へ
   * 動的ルーティングするポートリゾルバ。
   * 現行の固定クロージャ `ports()` および `#runningOperation()` を完全に置換する。
   */
  protected resolvePorts(context: ToolInvocationContext): HarnessPorts {
    const session = this.#sessions.requireActiveForTool(context.conversationId, context.toolName);
    return {
      sandbox: this.#pool().createPortForLease(session.sandboxLeaseId, session.executionMode),
      github: this.#createGitHubReadPort(),
      findings: {
        report: async (finding) => {
          this.#findings.record(session.operationId, finding);
        },
      },
    };
  }

  /**
   * Orchestrator 専用の GitHub 書込ポート（Step 5 決定論的投稿・スレッド解決用）。
   * Agent ツール (`resolvePorts`) には一切露出しない。
   */
  protected githubWritePort(): GitHubWritePort {
    const client = () => this.#createPullRequestClient();
    return {
      postReview: (body) => client().postReview(body),
      resolveThread: (threadId) => client().resolveThread(threadId),
    };
  }

  #createGitHubReadPort(): GitHubReadPort {
    return {
      getDiff: () => this.#createPullRequestClient().getDiff(),
    };
  }

  #createPullRequestClient() {
    const target = this.#requireTarget();
    return createPullRequestClient({
      repository: target.repository,
      pullNumber: target.pullNumber,
      getToken: () => this.#getInstallationToken(target.installationId),
    });
  }

  #pool(): SandboxPool {
    if (!this.#sandboxPool) {
      const jobsProxy = {
        push: (opts: Parameters<Lifecycle["jobs"]["push"]>[0]) => this.lifecycle.jobs.push(opts),
        cancel: (id: string) => this.lifecycle.jobs.cancel(id),
        reschedule: (id: string, time: number) => this.lifecycle.jobs.reschedule(id, time),
        get: (id: string) => this.lifecycle.jobs.get(id),
        list: () => this.lifecycle.jobs.list(),
        rearm: () => this.lifecycle.jobs.rearm(),
      };
      this.#sandboxPool = new SandboxPool({
        sql: this.ctx.storage.sql,
        runner: this.env.RUNNER,
        jobs: jobsProxy,
        sessions: this.#sessions,
        getCheckoutToken: (installationId, repoName) =>
          this.#getCheckoutToken(installationId, repoName),
        abortSession: async (conversationId) => {
          await this.harness.abort({ session: conversationId });
        },
        hasPendingSessionWork: async (conversationId) => {
          const pending = await this.harness.pending({ session: conversationId });
          return pending.length > 0;
        },
        isDeliveryDeferred: (leaseId) => this.#hasDeferredDeliveryForLease(leaseId),
        isAdmittingStart: () => this.#admittingStarts > 0,
        onProvisionReady: (lease) => this.#onLeaseProvisionReady(lease),
        onProvisionFailed: (lease, message) => this.#onLeaseProvisionFailed(lease, message),
        getMaxLifetimeMs: () => this.sandboxMaxLifetimeMs(),
        getCleanupPollMs: () => this.sandboxCleanupPollMs(),
        getDestroyRetryBaseDelayMs: () => this.sandboxDestroyRetryBaseDelayMs(),
        getDestroyTimeoutMs: () => this.sandboxDestroyTimeoutMs(),
        getProvisionRetryDelaysMs: () => this.sandboxProvisionRetryDelaysMs(),
        getIdleGraceMs: () => this.sandboxIdleGraceMs(),
        random: () => this.sandboxJitterRandom(),
      });
    }
    return this.#sandboxPool;
  }

  async #createConversationForRole(
    role: AgentRole,
    executionMode: SandboxExecutionMode,
  ): Promise<string> {
    const pi = await this.harness.pi();
    const allTools = this.#registry
      .snapshot()
      .tools()
      .map((entry) => entry.tool);
    const selectedTools = selectToolsForRole(allTools, role, executionMode);
    const conversation = await pi.createConversation(
      {
        ownership: { kind: "ownerless" },
        agent: {
          ...this.harness.agentDefaults(),
          tools: selectedTools,
        },
      },
      BACKGROUND_CONTEXT,
    );
    return String(conversation.id);
  }

  async #onLeaseProvisionReady(lease: SandboxLease): Promise<void> {
    const delivery = this.#getDeferredDeliveryByLease(lease.leaseId);
    if (!delivery) {
      return;
    }
    this.#admittingStarts += 1;
    try {
      const role: AgentRole = delivery.role ?? "main";
      const executionMode: SandboxExecutionMode = delivery.executionMode ?? lease.executionMode;
      const conversationId =
        delivery.conversationId ?? (await this.#createConversationForRole(role, executionMode));
      if (this.#pool().getLease(lease.leaseId)?.status !== "ready") {
        throw new Error("sandbox lease was released while resuming deferred delivery");
      }

      this.#sessions.register({
        conversationId,
        runId: lease.runId,
        operationId: delivery.deliveryId,
        generation: lease.generation,
        role,
        sandboxLeaseId: lease.leaseId,
        executionMode,
      });

      const prompt = buildReviewPrompt(
        {
          deliveryId: delivery.deliveryId,
          repository: delivery.repository ?? lease.repository,
          pullNumber: delivery.pullNumber ?? lease.pullNumber,
          headSha: delivery.headSha ?? lease.headSha,
        },
        lease.testCommands,
      );
      let receipt: PiReceipt;
      try {
        receipt = await this.harness.submit(prompt, {
          session: conversationId,
          operationId: delivery.deliveryId,
        });
      } catch (error) {
        this.#sessions.markAborted(conversationId);
        await this.#pool().release(lease.leaseId, "setup_failed", {
          swallowErrors: true,
          finalStatus: "failed",
        });
        throw error;
      }

      this.ctx.storage.sql.exec(
        `UPDATE review_deliveries
         SET conversation_id = ?, status = 'submitted', last_error = NULL, updated_at = ?
         WHERE delivery_id = ?`,
        conversationId,
        Date.now(),
        delivery.deliveryId,
      );
      this.#notifyDeferredWaiters(delivery.deliveryId);
      if (receipt.accepted) {
        this.#watchOperationCompletion(conversationId, receipt.operationId, lease.leaseId);
      } else {
        this.#sessions.markCompleted(conversationId);
        this.ctx.waitUntil(
          this.#pool().release(lease.leaseId, "review_completed", { swallowErrors: true }),
        );
      }
    } finally {
      this.#admittingStarts -= 1;
    }
  }

  async #onLeaseProvisionFailed(lease: SandboxLease, errorMessage: string): Promise<void> {
    const delivery = this.#getDeferredDeliveryByLease(lease.leaseId);
    if (!delivery) {
      return;
    }
    this.ctx.storage.sql.exec(
      `UPDATE review_deliveries
       SET status = 'failed', last_error = ?, updated_at = ?
       WHERE delivery_id = ? AND status = 'deferred'`,
      errorMessage,
      Date.now(),
      delivery.deliveryId,
    );
    this.#notifyDeferredWaiters(delivery.deliveryId);
  }

  #watchOperationCompletion(conversationId: string, operationId: string, leaseId: string): void {
    const work = (async () => {
      try {
        await this.harness.wait(operationId, { session: conversationId });
      } catch (error) {
        // 待機中断時は永続クリーンアップジョブに委ねる
        console.warn({
          event: "orchestrator.operation.wait_interrupted",
          conversationId,
          operationId,
          leaseId,
          error: error instanceof Error ? error.message : String(error),
        });
      }
      this.#sessions.markCompleted(conversationId);
      await this.#pool().release(leaseId, "review_completed", { swallowErrors: true });
    })();
    this.ctx.waitUntil(work);
  }

  #waitForDeferredTransition(deliveryId: string): Promise<void> {
    return new Promise<void>((resolve) => {
      let waiters = this.#deferredWaiters.get(deliveryId);
      if (!waiters) {
        waiters = new Set();
        this.#deferredWaiters.set(deliveryId, waiters);
      }
      const onWake = () => {
        clearTimeout(timer);
        waiters?.delete(onWake);
        if (waiters && waiters.size === 0) {
          this.#deferredWaiters.delete(deliveryId);
        }
        resolve();
      };
      const timer = setTimeout(onWake, DEFERRED_POLL_FALLBACK_MS);
      waiters.add(onWake);
    });
  }

  #notifyDeferredWaiters(deliveryId: string): void {
    const waiters = this.#deferredWaiters.get(deliveryId);
    if (!waiters) {
      return;
    }
    for (const wake of [...waiters]) {
      wake();
    }
  }

  #duplicateReceiptFor(existing: DeliveryRecord): Promise<PiReceipt> | PiReceipt {
    if (existing.conversationId !== null) {
      return {
        operationId: existing.deliveryId,
        session: existing.conversationId,
        accepted: false,
      };
    }
    return this.harness.submit("", { operationId: existing.deliveryId });
  }

  #ensureSchema(): void {
    this.#sessions.ensureSchema();
    this.#pool().ensureSchema();
    // checked_out_sha / test_commands_json / sandbox_* 列は既存 DO SQLite との後方互換維持のため残置
    this.ctx.storage.sql.exec(`CREATE TABLE IF NOT EXISTS review_target (
      id INTEGER PRIMARY KEY CHECK (id = 1),
      repository TEXT NOT NULL,
      pull_number INTEGER NOT NULL,
      head_sha TEXT NOT NULL,
      installation_id INTEGER NOT NULL,
      checked_out_sha TEXT,
      test_commands_json TEXT NOT NULL DEFAULT '[]',
      sandbox_active INTEGER NOT NULL DEFAULT 0,
      sandbox_generation INTEGER NOT NULL DEFAULT 0,
      sandbox_expires_at INTEGER
    )`);
    this.ctx.storage.sql.exec(`CREATE TABLE IF NOT EXISTS review_deliveries (
      delivery_id TEXT PRIMARY KEY,
      created_at INTEGER NOT NULL,
      run_id TEXT,
      conversation_id TEXT,
      lease_id TEXT,
      role TEXT,
      execution_mode TEXT,
      install_mode TEXT,
      repository TEXT,
      pull_number INTEGER,
      head_sha TEXT,
      installation_id INTEGER,
      status TEXT NOT NULL DEFAULT 'submitted',
      last_error TEXT,
      updated_at INTEGER
    )`);

    // 旧スキーマの review_deliveries から段階的に列を追加する
    const deliveryCols = new Set(
      this.ctx.storage.sql
        .exec<{ name: string }>("PRAGMA table_info(review_deliveries)")
        .toArray()
        .map((col) => col.name),
    );
    const migrations: ReadonlyArray<readonly [string, string]> = [
      ["run_id", "ALTER TABLE review_deliveries ADD COLUMN run_id TEXT"],
      ["conversation_id", "ALTER TABLE review_deliveries ADD COLUMN conversation_id TEXT"],
      ["lease_id", "ALTER TABLE review_deliveries ADD COLUMN lease_id TEXT"],
      ["role", "ALTER TABLE review_deliveries ADD COLUMN role TEXT"],
      ["execution_mode", "ALTER TABLE review_deliveries ADD COLUMN execution_mode TEXT"],
      ["install_mode", "ALTER TABLE review_deliveries ADD COLUMN install_mode TEXT"],
      ["repository", "ALTER TABLE review_deliveries ADD COLUMN repository TEXT"],
      ["pull_number", "ALTER TABLE review_deliveries ADD COLUMN pull_number INTEGER"],
      ["head_sha", "ALTER TABLE review_deliveries ADD COLUMN head_sha TEXT"],
      ["installation_id", "ALTER TABLE review_deliveries ADD COLUMN installation_id INTEGER"],
      [
        "status",
        "ALTER TABLE review_deliveries ADD COLUMN status TEXT NOT NULL DEFAULT 'submitted'",
      ],
      ["last_error", "ALTER TABLE review_deliveries ADD COLUMN last_error TEXT"],
      ["updated_at", "ALTER TABLE review_deliveries ADD COLUMN updated_at INTEGER"],
    ];
    for (const [col, ddl] of migrations) {
      if (!deliveryCols.has(col)) {
        this.ctx.storage.sql.exec(ddl);
      }
    }
  }

  #getDelivery(deliveryId: string): DeliveryRecord | null {
    const row = this.ctx.storage.sql
      .exec<{
        delivery_id: string;
        run_id: string | null;
        conversation_id: string | null;
        lease_id: string | null;
        role: AgentRole | null;
        execution_mode: SandboxExecutionMode | null;
        install_mode: SandboxInstallMode | null;
        repository: string | null;
        pull_number: number | null;
        head_sha: string | null;
        installation_id: number | null;
        status: DeliveryStatus;
        last_error: string | null;
      }>(
        `SELECT delivery_id, run_id, conversation_id, lease_id, role, execution_mode, install_mode,
                repository, pull_number, head_sha, installation_id, status, last_error
         FROM review_deliveries WHERE delivery_id = ?`,
        deliveryId,
      )
      .toArray()[0];
    return row ? mapDeliveryRow(row) : null;
  }

  #getDeferredDeliveryByLease(leaseId: string): DeliveryRecord | null {
    const row = this.ctx.storage.sql
      .exec<{
        delivery_id: string;
        run_id: string | null;
        conversation_id: string | null;
        lease_id: string | null;
        role: AgentRole | null;
        execution_mode: SandboxExecutionMode | null;
        install_mode: SandboxInstallMode | null;
        repository: string | null;
        pull_number: number | null;
        head_sha: string | null;
        installation_id: number | null;
        status: DeliveryStatus;
        last_error: string | null;
      }>(
        `SELECT delivery_id, run_id, conversation_id, lease_id, role, execution_mode, install_mode,
                repository, pull_number, head_sha, installation_id, status, last_error
         FROM review_deliveries WHERE lease_id = ? AND status = 'deferred'`,
        leaseId,
      )
      .toArray()[0];
    return row ? mapDeliveryRow(row) : null;
  }

  #hasDeferredDeliveryForLease(leaseId: string): boolean {
    return this.#getDeferredDeliveryByLease(leaseId) !== null;
  }

  #recordDelivery(record: DeliveryRecord): void {
    const now = Date.now();
    this.ctx.storage.sql.exec(
      `INSERT INTO review_deliveries (
         delivery_id, created_at, run_id, conversation_id, lease_id, role,
         execution_mode, install_mode, repository, pull_number, head_sha,
         installation_id, status, last_error, updated_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(delivery_id) DO UPDATE SET
         run_id = excluded.run_id,
         conversation_id = excluded.conversation_id,
         lease_id = excluded.lease_id,
         role = excluded.role,
         execution_mode = excluded.execution_mode,
         install_mode = excluded.install_mode,
         repository = excluded.repository,
         pull_number = excluded.pull_number,
         head_sha = excluded.head_sha,
         installation_id = excluded.installation_id,
         status = excluded.status,
         last_error = excluded.last_error,
         updated_at = excluded.updated_at`,
      record.deliveryId,
      now,
      record.runId,
      record.conversationId,
      record.leaseId,
      record.role,
      record.executionMode,
      record.installMode,
      record.repository,
      record.pullNumber,
      record.headSha,
      record.installationId,
      record.status,
      record.lastError,
      now,
    );
  }

  #getInstallationToken(installationId: number): Promise<string> {
    return issueInstallationToken({
      appId: this.env.GITHUB_APP_ID,
      privateKey: this.env.GITHUB_APP_PRIVATE_KEY,
      installationId,
    });
  }

  #getCheckoutToken(installationId: number, repositoryName: string): Promise<string> {
    return issueInstallationToken(
      {
        appId: this.env.GITHUB_APP_ID,
        privateKey: this.env.GITHUB_APP_PRIVATE_KEY,
        installationId,
      },
      {
        repositories: [repositoryName],
        permissions: { contents: "read" },
      },
    );
  }

  #saveTarget(request: ReviewRequest): void {
    this.ctx.storage.sql.exec(
      `INSERT INTO review_target (id, repository, pull_number, head_sha, installation_id, checked_out_sha)
       VALUES (1, ?, ?, ?, ?, NULL)
       ON CONFLICT(id) DO UPDATE SET
         repository = excluded.repository,
         pull_number = excluded.pull_number,
         head_sha = excluded.head_sha,
         installation_id = CASE
           WHEN excluded.installation_id != 0 THEN excluded.installation_id
           ELSE review_target.installation_id
         END`,
      request.repository,
      request.pullNumber,
      request.headSha,
      request.installationId ?? 0,
    );
  }

  #getTarget(): ReviewTarget | null {
    const row = this.ctx.storage.sql
      .exec<{
        repository: string;
        pull_number: number;
        head_sha: string;
        installation_id: number;
      }>(
        `SELECT repository, pull_number, head_sha, installation_id
         FROM review_target WHERE id = 1`,
      )
      .toArray()[0];
    if (!row) {
      return null;
    }
    return {
      repository: row.repository,
      pullNumber: row.pull_number,
      headSha: row.head_sha,
      installationId: row.installation_id,
    };
  }

  #requireTarget(): ReviewTarget {
    const target = this.#getTarget();
    if (!target) {
      throw new Error("review target is not initialized; call start() first");
    }
    return target;
  }
}

function buildReviewPrompt(request: ReviewRequest, testCommands: readonly string[]): string {
  const base = `${request.repository} の Pull Request #${request.pullNumber}（head: ${request.headSha}）をレビューしてください。`;
  if (testCommands.length === 0) {
    return base;
  }
  return `${base}\nテストコマンドの候補: ${testCommands.join(", ")}`;
}

function mapDeliveryRow(row: {
  readonly delivery_id: string;
  readonly run_id: string | null;
  readonly conversation_id: string | null;
  readonly lease_id: string | null;
  readonly role: AgentRole | null;
  readonly execution_mode: SandboxExecutionMode | null;
  readonly install_mode: SandboxInstallMode | null;
  readonly repository: string | null;
  readonly pull_number: number | null;
  readonly head_sha: string | null;
  readonly installation_id: number | null;
  readonly status: DeliveryStatus;
  readonly last_error: string | null;
}): DeliveryRecord {
  return {
    deliveryId: row.delivery_id,
    runId: row.run_id,
    conversationId: row.conversation_id,
    leaseId: row.lease_id,
    role: row.role,
    executionMode: row.execution_mode,
    installMode: row.install_mode,
    repository: row.repository,
    pullNumber: row.pull_number,
    headSha: row.head_sha,
    installationId: row.installation_id,
    status: row.status,
    lastError: row.last_error,
  };
}

function parseLeaseJobPayload(
  raw: unknown,
): { readonly leaseId: string; readonly finalStatus?: "destroyed" | "failed" } | null {
  if (typeof raw !== "object" || raw === null) {
    return null;
  }
  const record = raw as Record<string, unknown>;
  if (typeof record.leaseId !== "string" || record.leaseId.length === 0) {
    return null;
  }
  const finalStatus =
    record.finalStatus === "destroyed" || record.finalStatus === "failed"
      ? record.finalStatus
      : undefined;
  return {
    leaseId: record.leaseId,
    ...(finalStatus !== undefined ? { finalStatus } : {}),
  };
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
