import { DatabaseSync } from "node:sqlite";
import {
  type ExecResult,
  formatSandboxTransientError,
  MAX_GENERATED_PHYSICAL_SANDBOX_ID_LENGTH,
  type SandboxExecOptions,
  type SandboxService,
  type SandboxTarget,
} from "@repo/harness";
import type { LifecycleJob, LifecycleJobPushOptions, LifecycleJobs } from "agents/lifecycle";
import { describe, expect, it, vi } from "vitest";

import {
  computeProvisionRetryDelayMs,
  DEFAULT_PROVISION_RETRY_DELAYS_MS,
  destroyRetryJobId,
  provisionRetryJobId,
  SANDBOX_CLEANUP_JOB_ID,
  SANDBOX_DESTROY_RETRY_JOB_FN,
  SANDBOX_PROVISION_RETRY_JOB_FN,
  SandboxPool,
} from "./sandbox-pool.js";
import { SessionLeaseStore } from "./session-leases.js";

function createTestSqlStorage(): SqlStorage {
  const db = new DatabaseSync(":memory:");
  return {
    exec<T extends Record<string, SqlStorageValue>>(
      query: string,
      ...bindings: unknown[]
    ): SqlStorageCursor<T> {
      const stmt = db.prepare(query);
      const params = bindings as Array<string | number | null | Uint8Array>;
      const trimmed = query.trimStart().toUpperCase();
      if (trimmed.startsWith("SELECT") || trimmed.startsWith("PRAGMA")) {
        const rows = stmt.all(...params) as T[];
        return {
          toArray: () => rows,
        } as unknown as SqlStorageCursor<T>;
      }
      stmt.run(...params);
      return {
        toArray: () => [],
      } as unknown as SqlStorageCursor<T>;
    },
  } as unknown as SqlStorage;
}

function createFakeJobs() {
  const map = new Map<string, LifecycleJob>();
  const pushed: LifecycleJobPushOptions[] = [];
  const jobs: LifecycleJobs = {
    push: async (options) => {
      pushed.push(options);
      const id = options.id ?? crypto.randomUUID();
      const job: LifecycleJob = {
        id,
        capability: "host",
        fn: options.fn,
        time: options.time,
        payload: options.payload,
        retry: options.retry,
        singleflight: options.singleflight ?? false,
        exclusive: options.exclusive ?? false,
        recoveryLoop: options.recoveryLoop ?? false,
        createdAt: Math.floor(Date.now() / 1000),
      };
      map.set(id, job);
      return job;
    },
    cancel: async (id) => map.delete(id),
    reschedule: async (id, time) => {
      const existing = map.get(id);
      if (!existing) return false;
      map.set(id, { ...existing, time });
      return true;
    },
    get: (id) => map.get(id),
    list: () => [...map.values()].sort((a, b) => a.time - b.time),
    rearm: async () => {},
  };
  return { jobs, map, pushed };
}

function createFakeRunner(initialRepoFiles: Record<string, string> = {}) {
  const filesBySandbox = new Map<string, Map<string, string>>();
  const execCalls: Array<{
    readonly target: SandboxTarget;
    readonly command: string;
    readonly options: SandboxExecOptions | undefined;
  }> = [];
  const destroyed: SandboxTarget[] = [];
  let destroyAttemptCount = 0;
  let checkoutFailures: Array<Error | ExecResult> = [];
  let installFailures: Array<Error | ExecResult> = [];
  let destroyFailuresRemaining = 0;
  let destroyGate: Promise<void> | null = null;
  let installDelayMs = 0;

  const ensureFiles = (sandboxId: string) => {
    let files = filesBySandbox.get(sandboxId);
    if (!files) {
      files = new Map();
      filesBySandbox.set(sandboxId, files);
    }
    return files;
  };

  const runner: SandboxService = {
    exec: async (target, command, options) => {
      execCalls.push({ target, command, options });
      if (options?.egress?.profile === "checkout") {
        const next = checkoutFailures.shift();
        if (next instanceof Error) {
          throw next;
        }
        if (next !== undefined) {
          return next;
        }
        const files = ensureFiles(target.sandboxId);
        files.clear();
        for (const [k, v] of Object.entries(initialRepoFiles)) {
          files.set(k, v);
        }
        return { stdout: "", stderr: "", exitCode: 0 };
      }
      if (options?.egress?.profile === "install") {
        if (installDelayMs > 0) {
          await new Promise((resolve) => setTimeout(resolve, installDelayMs));
        }
        const next = installFailures.shift();
        if (next instanceof Error) {
          throw next;
        }
        if (next !== undefined) {
          return next;
        }
        ensureFiles(target.sandboxId).set("node_modules/.installed", command);
        return { stdout: `installed: ${command}`, stderr: "", exitCode: 0 };
      }
      const hasInstalled = ensureFiles(target.sandboxId).has("node_modules/.installed");
      return {
        stdout: hasInstalled ? `PASS:${command}` : `NO_DEPS:${command}`,
        stderr: "",
        exitCode: 0,
      };
    },
    readFile: async (target, path) => {
      const content = ensureFiles(target.sandboxId).get(path);
      if (content === undefined) {
        throw new Error(`ENOENT: ${path}`);
      }
      return content;
    },
    writeFile: async (target, path, content) => {
      ensureFiles(target.sandboxId).set(path, content);
    },
    listFiles: async (target) => [...ensureFiles(target.sandboxId).keys()],
    destroy: async (target) => {
      destroyAttemptCount += 1;
      if (destroyGate !== null) {
        await destroyGate;
      }
      if (destroyFailuresRemaining > 0) {
        destroyFailuresRemaining -= 1;
        throw new Error("simulated destroy failure");
      }
      destroyed.push(target);
      filesBySandbox.delete(target.sandboxId);
    },
  };

  return {
    runner,
    filesBySandbox,
    execCalls,
    destroyed,
    getDestroyAttemptCount: () => destroyAttemptCount,
    setCheckoutFailures: (list: Array<Error | ExecResult>) => {
      checkoutFailures = [...list];
    },
    setInstallFailures: (list: Array<Error | ExecResult>) => {
      installFailures = [...list];
    },
    setDestroyFailuresRemaining: (count: number) => {
      destroyFailuresRemaining = count;
    },
    setDestroyGate: (gate: Promise<void> | null) => {
      destroyGate = gate;
    },
    setInstallDelayMs: (ms: number) => {
      installDelayMs = ms;
    },
  };
}

describe("computeProvisionRetryDelayMs", () => {
  it("15s→30s→60s→120s の指数バックオフと ±20% ジッターを計算し retryAfterMs も尊重する", () => {
    expect([0, 1, 2, 3].map((i) => computeProvisionRetryDelayMs(i, { random: () => 0.5 }))).toEqual(
      [...DEFAULT_PROVISION_RETRY_DELAYS_MS],
    );

    // 最小ジッター (0.8x) と最大ジッター (1.2x)
    expect(computeProvisionRetryDelayMs(0, { random: () => 0 })).toBe(12_000);
    expect(computeProvisionRetryDelayMs(0, { random: () => 1 })).toBe(18_000);
    expect(computeProvisionRetryDelayMs(3, { random: () => 1 })).toBe(144_000);

    // retryAfterMs がバックオフを上回る場合は採用し、180s でクランプ
    expect(computeProvisionRetryDelayMs(0, { random: () => 0.5, retryAfterMs: 45_000 })).toBe(
      45_000,
    );
    expect(computeProvisionRetryDelayMs(3, { random: () => 0.5, retryAfterMs: 999_999 })).toBe(
      180_000,
    );
  });
});

describe("SandboxPool", () => {
  const nodeRepoFiles = {
    "package.json": JSON.stringify({ name: "demo", scripts: { test: "vitest run" } }),
    "pnpm-lock.yaml": "lockfileVersion: '9.0'\n",
    "src/app.ts": "export const value = 1;\n",
  };

  function setupPool(options?: {
    repoFiles?: Record<string, string>;
    now?: () => number;
    random?: () => number;
    retryDelaysMs?: readonly number[];
    maxLifetimeMs?: number;
    idleGraceMs?: number;
    onProvisionReady?: (lease: unknown) => Promise<void>;
    onProvisionFailed?: (lease: unknown, message: string) => Promise<void>;
  }) {
    const sql = createTestSqlStorage();
    const sessions = new SessionLeaseStore(sql, { now: options?.now ?? (() => Date.now()) });
    const fakeJobs = createFakeJobs();
    const fakeRunner = createFakeRunner(options?.repoFiles ?? nodeRepoFiles);
    const abortedSessions: string[] = [];
    const pendingSessions = new Set<string>();

    const pool = new SandboxPool({
      sql,
      runner: fakeRunner.runner,
      jobs: fakeJobs.jobs,
      sessions,
      getCheckoutToken: async () => "ghs_test_token",
      abortSession: async (id) => {
        abortedSessions.push(id);
      },
      hasPendingSessionWork: async (id) => pendingSessions.has(id),
      onProvisionReady: options?.onProvisionReady,
      onProvisionFailed: options?.onProvisionFailed,
      getMaxLifetimeMs: () => options?.maxLifetimeMs ?? 30 * 60 * 1_000,
      getCleanupPollMs: () => 60_000,
      getDestroyRetryBaseDelayMs: () => 30_000,
      getDestroyTimeoutMs: () => 5_000,
      getProvisionRetryDelaysMs: () => options?.retryDelaysMs ?? DEFAULT_PROVISION_RETRY_DELAYS_MS,
      getIdleGraceMs: () => options?.idleGraceMs ?? 15_000,
      random: options?.random ?? (() => 0.5),
      now: options?.now ?? (() => Date.now()),
    });

    return { sql, sessions, fakeJobs, fakeRunner, abortedSessions, pendingSessions, pool };
  }

  it("並列 Agent（Main + Verifier × 5）へ衝突しない 51 文字以下の独立 Sandbox を割り当て、段階的即座破棄で Step 4〜5 のコンテナ数を 0 に保つ", async () => {
    const { pool, fakeRunner } = setupPool();

    // Step 2: Main Sandbox 確保
    const mainRes = await pool.acquire({
      runId: "run-parallel",
      generation: 1,
      role: "main",
      roleSlug: "main",
      repository: "yharuto0917/adversarial-pr-review-harness",
      pullNumber: 66,
      headSha: "abc1234",
      installationId: 42,
      installMode: "lazy",
    });
    expect(mainRes.status).toBe("ready");
    if (mainRes.status !== "ready") return;
    expect(mainRes.lease.target.sandboxId.length).toBeLessThanOrEqual(
      MAX_GENERATED_PHYSICAL_SANDBOX_ID_LENGTH,
    );
    expect(pool.activeContainerCount("run-parallel")).toBe(1);

    // Step 2 終了直後に Main Sandbox を即破棄
    await pool.releaseByRole("run-parallel", "main", "stage_completed");
    expect(pool.activeContainerCount("run-parallel")).toBe(0);
    expect(fakeRunner.destroyed.map((t) => t.sandboxId)).toEqual([mainRes.lease.target.sandboxId]);

    // Step 3: 5 体の Verifier を並列起動
    const verifierResults = await Promise.all(
      [0, 1, 2, 3, 4].map((idx) =>
        pool.acquire({
          runId: "run-parallel",
          generation: 1,
          role: "verifier",
          roleSlug: `verifier-${idx}`,
          repository: "yharuto0917/adversarial-pr-review-harness",
          pullNumber: 66,
          headSha: "abc1234",
          installationId: 42,
          installMode: "lazy",
        }),
      ),
    );
    const leases = verifierResults.map((res) => {
      expect(res.status).toBe("ready");
      if (res.status !== "ready") throw new Error("unexpected");
      return res.lease;
    });
    const uniqueIds = new Set(leases.map((l) => l.target.sandboxId));
    expect(uniqueIds.size).toBe(5);
    for (const id of uniqueIds) {
      expect(id.length).toBeLessThanOrEqual(MAX_GENERATED_PHYSICAL_SANDBOX_ID_LENGTH);
    }
    expect(pool.activeContainerCount("run-parallel")).toBe(5);

    // 完了した Verifier 個体から順次即破棄（他個体はそのまま継続可能）
    const lease0 = leases[0];
    const lease2 = leases[2];
    if (!lease0 || !lease2) throw new Error("expected verifier leases");
    await pool.release(lease2.leaseId, "verifier_completed");
    expect(pool.activeContainerCount("run-parallel")).toBe(4);
    await expect(
      pool.createPortForLease(lease2.leaseId, "full").readFile("src/app.ts"),
    ).rejects.toThrow(/no longer active/);
    await expect(
      pool.createPortForLease(lease0.leaseId, "full").readFile("src/app.ts"),
    ).resolves.toBe("export const value = 1;\n");

    // 残り 4 体も順次即破棄 → Step 4〜5 はアクティブコンテナ 0
    for (const idx of [0, 4, 1, 3]) {
      const targetLease = leases[idx];
      if (!targetLease) throw new Error("expected verifier lease");
      await pool.release(targetLease.leaseId, "verifier_completed");
    }
    expect(pool.activeContainerCount("run-parallel")).toBe(0);
    expect(() => pool.assertZeroActiveContainers("run-parallel")).not.toThrow();
  });

  it("Lazy Install は checkout 時に install せず、readFile でも走らず、初回 exec の並列呼び出しを 1 回の egress:install に合流する", async () => {
    const { pool, fakeRunner } = setupPool();
    fakeRunner.setInstallDelayMs(20);

    const acquired = await pool.acquire({
      runId: "run-lazy",
      generation: 1,
      role: "main",
      roleSlug: "main",
      repository: "octo/repo",
      pullNumber: 10,
      headSha: "sha1",
      installationId: 1,
      installMode: "lazy",
    });
    expect(acquired.status).toBe("ready");
    if (acquired.status !== "ready") return;
    expect(acquired.lease.installState).toBe("pending");
    expect(acquired.lease.testCommands).toEqual(["pnpm test"]);

    // checkout のみで install はまだ 0 回
    expect(fakeRunner.execCalls.map((c) => c.options?.egress?.profile)).toEqual(["checkout"]);

    // readFile / listFiles でも install は走らない
    const port = pool.createPortForLease(acquired.lease.leaseId, "full");
    expect(await port.readFile("src/app.ts")).toBe("export const value = 1;\n");
    expect(await port.listFiles(".")).toContain("package.json");
    expect(
      fakeRunner.execCalls.filter((c) => c.options?.egress?.profile === "install"),
    ).toHaveLength(0);

    // 同一ターンで 2 つの exec を並列実行しても setupProject (egress: install) は 1 回だけ合流実行される
    const [r1, r2] = await Promise.all([port.exec("pnpm test"), port.exec("pnpm test")]);
    expect(r1.stdout).toBe("PASS:pnpm test");
    expect(r2.stdout).toBe("PASS:pnpm test");

    const installCalls = fakeRunner.execCalls.filter(
      (c) => c.options?.egress?.profile === "install",
    );
    expect(installCalls).toHaveLength(1);
    expect(installCalls[0]?.command).toBe("pnpm install --frozen-lockfile");

    // 以降の exec は locked のまま再インストールなし
    await port.exec("pnpm test");
    expect(
      fakeRunner.execCalls.filter((c) => c.options?.egress?.profile === "install"),
    ).toHaveLength(1);
    expect(pool.getLease(acquired.lease.leaseId)?.installState).toBe("installed");
  });

  it("Lazy Install 完了前の write_file は先にクリーンなチェックアウト状態で ensureInstalled を完了させてから書込を許可する", async () => {
    const { pool, fakeRunner } = setupPool();
    const acquired = await pool.acquire({
      runId: "run-lazy-write",
      generation: 1,
      role: "verifier",
      roleSlug: "v0",
      repository: "octo/repo",
      pullNumber: 11,
      headSha: "sha1",
      installationId: 1,
      installMode: "lazy",
    });
    if (acquired.status !== "ready") throw new Error("expected ready");

    const port = pool.createPortForLease(acquired.lease.leaseId, "full");
    await port.writeFile("repro.test.ts", "test('repro', () => {});");

    // writeFile 実行前に install が完了済み（マニフェスト改ざん・symlink 経由の攻撃を構造的に防止）
    expect(pool.getLease(acquired.lease.leaseId)?.installState).toBe("installed");
    expect(
      fakeRunner.execCalls.filter((c) => c.options?.egress?.profile === "install"),
    ).toHaveLength(1);
    expect(await port.readFile("repro.test.ts")).toBe("test('repro', () => {});");
  });

  it("static_only と no_sandbox は exec / write_file / setupProject を機械的に遮断する", async () => {
    const { pool, fakeRunner } = setupPool();
    const acquired = await pool.acquire({
      runId: "run-static",
      generation: 1,
      role: "main",
      roleSlug: "main",
      repository: "octo/repo",
      pullNumber: 12,
      headSha: "sha1",
      installationId: 1,
      executionMode: "static_only",
      installMode: "eager", // static_only が優先され install は全面遮断される
    });
    if (acquired.status !== "ready") throw new Error("expected ready");
    expect(acquired.lease.installState).toBe("skipped");
    expect(
      fakeRunner.execCalls.filter((c) => c.options?.egress?.profile === "install"),
    ).toHaveLength(0);

    const staticPort = pool.createPortForLease(acquired.lease.leaseId, "static_only");
    expect(await staticPort.readFile("src/app.ts")).toBe("export const value = 1;\n");
    await expect(staticPort.exec("pnpm test")).rejects.toThrow(/static_only/);
    await expect(staticPort.writeFile("a.ts", "x")).rejects.toThrow(/static_only/);
    await expect(pool.ensureInstalled(acquired.lease.leaseId)).rejects.toThrow(/static_only/);

    const noSandboxPort = pool.createPortForLease(null, "no_sandbox");
    await expect(noSandboxPort.readFile("src/app.ts")).rejects.toThrow(/no_sandbox/);
    await expect(noSandboxPort.exec("echo hi")).rejects.toThrow(/no_sandbox/);
  });

  it("503 / コンテナ上限枯渇時は即失敗せず Lifecycle.jobs で 15s→30s→60s→120s 遅延再試行し、回復または上限超過収束する", async () => {
    let now = 1_000_000;
    const readyEvents: string[] = [];
    const failedEvents: string[] = [];
    const { pool, fakeRunner, fakeJobs } = setupPool({
      now: () => now,
      random: () => 0.5, // ちょうど基底値（15s, 30s, 60s, 120s）
      onProvisionReady: async (lease) => {
        readyEvents.push((lease as { leaseId: string }).leaseId);
      },
      onProvisionFailed: async (_lease, message) => {
        failedEvents.push(message);
      },
    });

    const err503 = () =>
      formatSandboxTransientError(
        { code: "CONTAINER_UNAVAILABLE", reason: "max_container_instances_exceeded" },
        "Maximum number of running container instances exceeded.",
      );

    // ケース 1: 3 回 503 の後、4 回目（60s 後）で回復
    fakeRunner.setCheckoutFailures([err503(), err503(), err503()]);

    const res = await pool.acquire({
      runId: "run-503-recover",
      generation: 1,
      role: "verifier",
      roleSlug: "v0",
      repository: "octo/repo",
      pullNumber: 20,
      headSha: "sha503",
      installationId: 1,
      installMode: "lazy",
    });
    expect(res.status).toBe("retry_scheduled");
    if (res.status !== "retry_scheduled") return;
    expect(res.nextRetryAt - now).toBe(15_000);
    expect(res.lease.retryCount).toBe(1);
    expect(pool.activeContainerCount("run-503-recover")).toBe(1);
    expect(() => pool.assertZeroActiveContainers("run-503-recover")).toThrow();

    const job = fakeJobs.map.get(provisionRetryJobId(res.lease.leaseId));
    expect(job?.fn).toBe(SANDBOX_PROVISION_RETRY_JOB_FN);
    expect(job?.retry).toEqual({ maxAttempts: 1 });

    // 1 回目リトライ (15s 後) → まだ 503 → 30s 後へ再スケジュール
    now = res.nextRetryAt;
    const retry1 = await pool.handleProvisionRetryJob(res.lease.leaseId);
    expect(retry1).toEqual({ rescheduleAt: now + 30_000 });

    // 2 回目リトライ (30s 後) → まだ 503 → 60s 後へ再スケジュール
    now += 30_000;
    const retry2 = await pool.handleProvisionRetryJob(res.lease.leaseId);
    expect(retry2).toEqual({ rescheduleAt: now + 60_000 });

    // 3 回目リトライ (60s 後) → 成功!
    now += 60_000;
    const retry3 = await pool.handleProvisionRetryJob(res.lease.leaseId);
    expect(retry3).toBeUndefined();
    expect(readyEvents).toEqual([res.lease.leaseId]);
    expect(pool.getLease(res.lease.leaseId)?.status).toBe("ready");

    // ケース 2: 5 回連続 503（初回 + 15s, 30s, 60s, 120s の 4 回リトライすべて失敗）で failed 収束
    fakeRunner.setCheckoutFailures([err503(), err503(), err503(), err503(), err503()]);
    const res2 = await pool.acquire({
      runId: "run-503-exhaust",
      generation: 1,
      role: "verifier",
      roleSlug: "v1",
      repository: "octo/repo",
      pullNumber: 20,
      headSha: "sha503",
      installationId: 1,
      installMode: "lazy",
    });
    expect(res2.status).toBe("retry_scheduled");
    if (res2.status !== "retry_scheduled") return;
    expect(res2.nextRetryAt - now).toBe(15_000);

    now += 15_000;
    expect(await pool.handleProvisionRetryJob(res2.lease.leaseId)).toEqual({
      rescheduleAt: now + 30_000,
    });
    now += 30_000;
    expect(await pool.handleProvisionRetryJob(res2.lease.leaseId)).toEqual({
      rescheduleAt: now + 60_000,
    });
    now += 60_000;
    expect(await pool.handleProvisionRetryJob(res2.lease.leaseId)).toEqual({
      rescheduleAt: now + 120_000,
    });
    now += 120_000;
    expect(await pool.handleProvisionRetryJob(res2.lease.leaseId)).toBeUndefined();

    expect(pool.getLease(res2.lease.leaseId)?.status).toBe("failed");
    expect(pool.activeContainerCount("run-503-exhaust")).toBe(0);
    expect(failedEvents).toHaveLength(1);
    expect(failedEvents[0]).toContain("max_container_instances_exceeded");
  });

  it("destroying 状態リースによる 1ms 無限アラームループを起こさず、direct リース（step1）も誤回収しない", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    let now = 500_000;
    const { pool, fakeRunner, fakeJobs } = setupPool({
      now: () => now,
      maxLifetimeMs: 1_000,
      idleGraceMs: 200,
    });

    // 1. direct リース (step1) は同一プロセス内で生存中なら idle_after_recovery で誤破棄されない
    const directRes = await pool.acquire({
      runId: "run-sweep",
      generation: 1,
      role: "step1",
      roleSlug: "step1",
      repository: "octo/repo",
      pullNumber: 30,
      headSha: "sha-sweep",
      installationId: 1,
      ownerKind: "direct",
      installMode: "lazy",
    });
    if (directRes.status !== "ready") throw new Error("expected ready");

    now += 500; // idleGraceMs (200ms) を超えても TTL (1000ms) 内なら保持
    const sweep1 = await pool.handleCleanupSweepJob();
    expect(pool.getLease(directRes.lease.leaseId)?.status).toBe("ready");
    expect(sweep1).toEqual({ rescheduleAt: 501_000 });

    // 2. TTL 超過時に destroy() が失敗して destroying になっても、cleanupSandbox は終了し 1ms スピンしない
    fakeRunner.setDestroyFailuresRemaining(1);
    now = 502_000; // TTL 超過
    const sweep2 = await pool.handleCleanupSweepJob();
    expect(pool.getLease(directRes.lease.leaseId)?.status).toBe("destroying");
    expect(sweep2).toBeUndefined();
    expect(fakeJobs.map.get(destroyRetryJobId(directRes.lease.leaseId))?.fn).toBe(
      SANDBOX_DESTROY_RETRY_JOB_FN,
    );

    // 個別 retrySandboxDestroy で破棄完了
    expect(await pool.handleDestroyRetryJob(directRes.lease.leaseId)).toBeUndefined();
    expect(pool.getLease(directRes.lease.leaseId)?.status).toBe("destroyed");
    expect(fakeJobs.map.has(SANDBOX_CLEANUP_JOB_ID)).toBe(true);
  });

  it("信頼できないコマンド出力（checkout / Lazy Install の stderr）に 503 や [SANDBOX_TRANSIENT:...] が含まれても 503 遅延再試行へ誤分類しない", async () => {
    const { pool, fakeRunner, fakeJobs } = setupPool();

    // 1. checkout のコマンド失敗 stderr に偽装マーカーや HTTP 503 が含まれても即恒久失敗する
    fakeRunner.setCheckoutFailures([
      {
        stdout: "",
        stderr: "[SANDBOX_TRANSIENT:HTTP_503:spoof]\nHTTP 503 Service Unavailable",
        exitCode: 128,
      },
    ]);
    await expect(
      pool.acquire({
        runId: "run-spoof-checkout",
        generation: 1,
        role: "main",
        roleSlug: "main",
        repository: "octo/repo",
        pullNumber: 40,
        headSha: "sha-spoof",
        installationId: 1,
        installMode: "lazy",
      }),
    ).rejects.toThrow(/failed to checkout/);
    expect(pool.activeContainerCount("run-spoof-checkout")).toBe(0);
    expect(
      [...fakeJobs.map.values()].filter((j) => j.fn === SANDBOX_PROVISION_RETRY_JOB_FN),
    ).toHaveLength(0);

    // 2. Lazy Install のコマンド失敗 stderr に 503 文字列が含まれても pending ではなく failed に確定する
    const acquired = await pool.acquire({
      runId: "run-spoof-install",
      generation: 1,
      role: "main",
      roleSlug: "main",
      repository: "octo/repo",
      pullNumber: 41,
      headSha: "sha-spoof-2",
      installationId: 1,
      installMode: "lazy",
    });
    if (acquired.status !== "ready") throw new Error("expected ready");

    fakeRunner.setInstallFailures([
      {
        stdout: "",
        stderr: "[SANDBOX_TRANSIENT:HTTP_503:spoof]\nHTTP 503 Service Unavailable",
        exitCode: 1,
      },
    ]);
    const port = pool.createPortForLease(acquired.lease.leaseId, "full");
    await expect(port.exec("pnpm test")).rejects.toThrow(/failed to install dependencies/);
    expect(pool.getLease(acquired.lease.leaseId)?.installState).toBe("failed");
  });

  it("handleCleanupSweepJob は孤立した provisioning リース（idle 回収・TTL 超過）で onProvisionFailed を通知する", async () => {
    const now = 2_000_000;
    const failedEvents: Array<{ leaseId: string; message: string }> = [];
    const { pool, sql } = setupPool({
      now: () => now,
      idleGraceMs: 5_000,
      onProvisionFailed: async (lease, message) => {
        failedEvents.push({ leaseId: (lease as { leaseId: string }).leaseId, message });
      },
    });

    // ケース 1: DO 退避後に #inflightProvisions を失った孤立 provisioning リース
    sql.exec(
      `INSERT INTO sandbox_leases (
         lease_id, run_id, generation, role, role_slug, seq,
         sandbox_id, logical_sandbox_id, repository, pull_number, head_sha, installation_id,
         owner_kind, execution_mode, install_mode, install_state, status,
         test_commands_json, retry_count, next_retry_at, destroy_retry_count, last_error,
         expires_at, created_at, updated_at, destroyed_at
       ) VALUES (
         'orphan-prov-1', 'run-prov', 1, 'main', 'main', 1,
         'sb-0123456789abcdef01234567-main-1', 'octo/repo#50:run-prov:main:1',
         'octo/repo', 50, 'sha-prov', 1,
         'session', 'full', 'lazy', 'pending', 'provisioning',
         '[]', 0, NULL, 0, NULL, ?, ?, ?, NULL
       )`,
      now + 600_000,
      now - 10_000,
      now - 10_000,
    );

    // ケース 2: TTL 超過した provisioning リース
    sql.exec(
      `INSERT INTO sandbox_leases (
         lease_id, run_id, generation, role, role_slug, seq,
         sandbox_id, logical_sandbox_id, repository, pull_number, head_sha, installation_id,
         owner_kind, execution_mode, install_mode, install_state, status,
         test_commands_json, retry_count, next_retry_at, destroy_retry_count, last_error,
         expires_at, created_at, updated_at, destroyed_at
       ) VALUES (
         'expired-prov-2', 'run-prov', 1, 'verifier', 'v0', 2,
         'sb-0123456789abcdef01234567-v0-2', 'octo/repo#50:run-prov:v0:2',
         'octo/repo', 50, 'sha-prov', 1,
         'session', 'full', 'lazy', 'pending', 'provisioning',
         '[]', 0, NULL, 0, NULL, ?, ?, ?, NULL
       )`,
      now - 1,
      now - 100_000,
      now - 100,
    );

    await pool.handleCleanupSweepJob();

    expect(pool.getLease("orphan-prov-1")?.status).toBe("failed");
    expect(pool.getLease("expired-prov-2")?.status).toBe("failed");
    expect(failedEvents).toEqual([
      {
        leaseId: "expired-prov-2",
        message: "sandbox lifetime expired while provisioning",
      },
      {
        leaseId: "orphan-prov-1",
        message: "sandbox provisioning was interrupted after DO recovery",
      },
    ]);
  });

  it("handleCleanupSweepJob は active セッションに未処理ワークが 0 件でも idleGraceMs 内は誤回収せず、経過後にのみ回収する", async () => {
    let now = 3_000_000;
    const { pool, sessions, fakeRunner } = setupPool({
      now: () => now,
      idleGraceMs: 15_000,
    });

    const acquired = await pool.acquire({
      runId: "run-idle-grace",
      generation: 1,
      role: "main",
      roleSlug: "main",
      repository: "octo/repo",
      pullNumber: 60,
      headSha: "sha-grace",
      installationId: 1,
      installMode: "lazy",
    });
    if (acquired.status !== "ready") throw new Error("expected ready");

    sessions.register({
      conversationId: "conv-grace-1",
      runId: "run-idle-grace",
      operationId: "op-grace-1",
      generation: 1,
      role: "main",
      sandboxLeaseId: acquired.lease.leaseId,
      executionMode: "full",
    });

    // pending work が 0 件でも idleGraceMs (15s) 経過前は回収しない
    now += 5_000;
    await pool.handleCleanupSweepJob();
    expect(pool.getLease(acquired.lease.leaseId)?.status).toBe("ready");
    expect(fakeRunner.destroyed).toHaveLength(0);

    // idleGraceMs 経過後に回収される
    now += 15_000;
    await pool.handleCleanupSweepJob();
    expect(pool.getLease(acquired.lease.leaseId)?.status).toBe("destroyed");
    expect(fakeRunner.destroyed).toHaveLength(1);
  });

  it("handleDestroyRetryJob と release(..., { forceAbortSessions: true }) が競合しても RUNNER.destroy は single-flight で 1 回のみ実行しセッション中断も漏らさない", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const { pool, sessions, fakeRunner, abortedSessions } = setupPool();

    const acquired = await pool.acquire({
      runId: "run-destroy-race",
      generation: 1,
      role: "main",
      roleSlug: "main",
      repository: "octo/repo",
      pullNumber: 61,
      headSha: "sha-race",
      installationId: 1,
      installMode: "lazy",
    });
    if (acquired.status !== "ready") throw new Error("expected ready");

    // 1 回目の破棄を失敗させて destroying 状態にする
    fakeRunner.setDestroyFailuresRemaining(1);
    await pool.release(acquired.lease.leaseId, "review_completed", { swallowErrors: true });
    expect(pool.getLease(acquired.lease.leaseId)?.status).toBe("destroying");
    expect(fakeRunner.getDestroyAttemptCount()).toBe(1);

    // 競合する強制中断で回収すべきアクティブセッションが存在する状況を再現
    sessions.register({
      conversationId: "conv-race-1",
      runId: "run-destroy-race",
      operationId: "op-race-1",
      generation: 1,
      role: "main",
      sandboxLeaseId: acquired.lease.leaseId,
      executionMode: "full",
    });

    let releaseDestroyGate!: () => void;
    fakeRunner.setDestroyGate(
      new Promise<void>((resolve) => {
        releaseDestroyGate = resolve;
      }),
    );

    const retryPromise = pool.handleDestroyRetryJob(acquired.lease.leaseId, "destroyed");
    await vi.waitFor(() => {
      expect(fakeRunner.getDestroyAttemptCount()).toBe(2);
    });

    // handleDestroyRetryJob が RUNNER.destroy 待機中に release(..., { forceAbortSessions: true }) が競合到着
    const forceReleasePromise = pool.release(acquired.lease.leaseId, "superseded", {
      forceAbortSessions: true,
      swallowErrors: true,
    });

    releaseDestroyGate();
    const [retryOutcome, releaseOutcome] = await Promise.all([retryPromise, forceReleasePromise]);

    expect(retryOutcome).toBeUndefined();
    expect(releaseOutcome).toEqual({ destroyed: true });
    // RUNNER.destroy は初回失敗 1 回 + リトライ 1 回のみ（重複実行されない）
    expect(fakeRunner.getDestroyAttemptCount()).toBe(2);
    expect(abortedSessions).toEqual(["conv-race-1"]);
    expect(sessions.get("conv-race-1")?.status).toBe("aborted");
    expect(pool.getLease(acquired.lease.leaseId)?.status).toBe("destroyed");
  });
});
