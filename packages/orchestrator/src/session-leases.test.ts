import { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "vitest";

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

describe("SessionLeaseStore", () => {
  it("会話 ID ごとにリースを登録・検証し、役割と実行モードでツール権限を機械的に分離する", () => {
    let clock = 1_000;
    const store = new SessionLeaseStore(createTestSqlStorage(), { now: () => clock });

    const main = store.register({
      conversationId: "conv-main",
      runId: "run-1",
      operationId: "op-main",
      generation: 1,
      role: "main",
      sandboxLeaseId: "lease-main",
      executionMode: "full",
    });
    expect(main.allowedTools).toEqual([
      "get_diff",
      "read_file",
      "list_files",
      "write_file",
      "exec",
      "report_finding",
    ]);

    const staticVerifier = store.register({
      conversationId: "conv-v0",
      runId: "run-1",
      operationId: "op-v0",
      generation: 1,
      role: "verifier",
      sandboxLeaseId: "lease-v0",
      executionMode: "static_only",
    });
    expect(staticVerifier.allowedTools).toEqual([
      "get_diff",
      "read_file",
      "list_files",
      "report_finding",
    ]);

    const synthesis = store.register({
      conversationId: "conv-synth",
      runId: "run-1",
      operationId: "op-synth",
      generation: 1,
      role: "synthesis",
      sandboxLeaseId: null,
      executionMode: "no_sandbox",
    });
    expect(synthesis.allowedTools).toEqual(["get_diff"]);

    // 正常解決
    expect(store.requireActiveForTool("conv-main", "exec").sandboxLeaseId).toBe("lease-main");
    expect(store.requireActiveForTool("conv-v0", "read_file").operationId).toBe("op-v0");
    expect(store.requireActiveForTool("conv-synth", "get_diff").sandboxLeaseId).toBeNull();

    // 未登録セッション（誤った ROOT_SESSION "1" 等）は拒否
    expect(() => store.requireActiveForTool("1", "get_diff")).toThrow(/no session lease/);

    // GitHub 書込ツールはいずれの役割でも拒否
    expect(() => store.requireActiveForTool("conv-main", "post_review")).toThrow(/not permitted/);
    expect(() => store.requireActiveForTool("conv-main", "resolve_thread")).toThrow(
      /not permitted/,
    );

    // static_only では exec / write_file を拒否
    expect(() => store.requireActiveForTool("conv-v0", "exec")).toThrow(/not permitted/);
    expect(() => store.requireActiveForTool("conv-v0", "write_file")).toThrow(/not permitted/);

    // synthesis では sandbox ツール・report_finding を拒否
    expect(() => store.requireActiveForTool("conv-synth", "read_file")).toThrow(/not permitted/);
    expect(() => store.requireActiveForTool("conv-synth", "report_finding")).toThrow(
      /not permitted/,
    );

    // completed / aborted 後は拒否
    clock += 100;
    store.markCompleted("conv-main");
    expect(() => store.requireActiveForTool("conv-main", "read_file")).toThrow(/no longer active/);

    store.markAborted("conv-v0");
    expect(() => store.requireActiveForTool("conv-v0", "read_file")).toThrow(/no longer active/);
  });

  it("不正な組み合わせ（no_sandbox + sandboxLeaseId 非 null / synthesis + full）を拒否し、リース単位一括終了ができる", () => {
    const store = new SessionLeaseStore(createTestSqlStorage());

    expect(() =>
      store.register({
        conversationId: "c1",
        runId: "r1",
        operationId: "o1",
        generation: 1,
        role: "synthesis",
        sandboxLeaseId: null,
        executionMode: "full",
      }),
    ).toThrow(RangeError);

    expect(() =>
      store.register({
        conversationId: "c2",
        runId: "r1",
        operationId: "o2",
        generation: 1,
        role: "main",
        sandboxLeaseId: "lease-1",
        executionMode: "no_sandbox",
      }),
    ).toThrow(RangeError);

    expect(() =>
      store.register({
        conversationId: "c3",
        runId: "r1",
        operationId: "o3",
        generation: 1,
        role: "main",
        sandboxLeaseId: null,
        executionMode: "full",
      }),
    ).toThrow(RangeError);

    store.register({
      conversationId: "c-a",
      runId: "run-1",
      operationId: "op-a",
      generation: 1,
      role: "verifier",
      sandboxLeaseId: "lease-shared",
      executionMode: "full",
    });
    store.register({
      conversationId: "c-b",
      runId: "run-1",
      operationId: "op-b",
      generation: 1,
      role: "verifier",
      sandboxLeaseId: "lease-other",
      executionMode: "full",
    });

    expect(store.listActiveByRun("run-1")).toHaveLength(2);
    expect(store.listAllActive()).toHaveLength(2);

    const affected = store.markBySandboxLease("lease-shared", "aborted");
    expect(affected.map((s) => s.conversationId)).toEqual(["c-a"]);
    expect(store.listActiveBySandboxLease("lease-shared")).toEqual([]);
    expect(store.listActiveByRun("run-1").map((s) => s.conversationId)).toEqual(["c-b"]);
  });
});
