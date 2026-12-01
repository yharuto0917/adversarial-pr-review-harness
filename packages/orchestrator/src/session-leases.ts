import { type AgentRole, allowedToolNamesFor, type SandboxExecutionMode } from "@repo/harness";

export type SessionLeaseStatus = "active" | "completed" | "aborted";

export interface SessionLease {
  readonly conversationId: string;
  readonly runId: string;
  readonly operationId: string;
  readonly generation: number;
  readonly role: AgentRole;
  readonly sandboxLeaseId: string | null;
  readonly executionMode: SandboxExecutionMode;
  readonly allowedTools: readonly string[];
  readonly status: SessionLeaseStatus;
  readonly createdAt: number;
  readonly updatedAt: number;
}

export interface RegisterSessionLeaseInput {
  readonly conversationId: string;
  readonly runId: string;
  readonly operationId: string;
  readonly generation: number;
  readonly role: AgentRole;
  readonly sandboxLeaseId: string | null;
  readonly executionMode: SandboxExecutionMode;
  readonly allowedTools?: readonly string[] | undefined;
}

interface SessionLeaseRow {
  [key: string]: SqlStorageValue;
  readonly conversation_id: string;
  readonly run_id: string;
  readonly operation_id: string;
  readonly generation: number;
  readonly role: AgentRole;
  readonly sandbox_lease_id: string | null;
  readonly execution_mode: SandboxExecutionMode;
  readonly allowed_tools_json: string;
  readonly status: SessionLeaseStatus;
  readonly created_at: number;
  readonly updated_at: number;
}

/**
 * Pi 会話 ID (`ToolExecutionApi.conversationId`) と Sandbox リース・操作 ID・許可ツール集合の
 * 対応を DO SQLite (`session_leases`) で管理するストア。
 *
 * ツール実行時の固定クロージャおよび `#runningOperation()` を完全に廃止し、
 * 複数 Agent の並列実行中でも O(1) で正確な Sandbox と operationId へルーティングする。
 */
export class SessionLeaseStore {
  readonly #sql: SqlStorage;
  readonly #now: () => number;

  constructor(sql: SqlStorage, options: { readonly now?: () => number } = {}) {
    this.#sql = sql;
    this.#now = options.now ?? (() => Date.now());
    this.ensureSchema();
  }

  ensureSchema(): void {
    this.#sql.exec(`CREATE TABLE IF NOT EXISTS session_leases (
      conversation_id TEXT PRIMARY KEY,
      run_id TEXT NOT NULL,
      operation_id TEXT NOT NULL,
      generation INTEGER NOT NULL,
      role TEXT NOT NULL,
      sandbox_lease_id TEXT,
      execution_mode TEXT NOT NULL DEFAULT 'full',
      allowed_tools_json TEXT NOT NULL DEFAULT '[]',
      status TEXT NOT NULL DEFAULT 'active',
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    )`);
    this.#sql.exec(`CREATE INDEX IF NOT EXISTS idx_session_leases_run
      ON session_leases (run_id, status)`);
    this.#sql.exec(`CREATE INDEX IF NOT EXISTS idx_session_leases_sandbox
      ON session_leases (sandbox_lease_id)`);
  }

  register(input: RegisterSessionLeaseInput): SessionLease {
    if (input.conversationId.trim().length === 0) {
      throw new RangeError("conversationId must be a non-empty string");
    }
    if (input.runId.trim().length === 0) {
      throw new RangeError("runId must be a non-empty string");
    }
    if (input.operationId.trim().length === 0) {
      throw new RangeError("operationId must be a non-empty string");
    }
    if (input.executionMode === "no_sandbox" && input.sandboxLeaseId !== null) {
      throw new RangeError('sandboxLeaseId must be null when executionMode is "no_sandbox"');
    }
    if (input.executionMode !== "no_sandbox" && input.sandboxLeaseId === null) {
      throw new RangeError(
        `sandboxLeaseId is required when executionMode is "${input.executionMode}"`,
      );
    }
    if (input.role === "synthesis" && input.executionMode !== "no_sandbox") {
      throw new RangeError(
        `synthesis role requires executionMode "no_sandbox", got "${input.executionMode}"`,
      );
    }

    const defaultAllowed = allowedToolNamesFor(input.role, input.executionMode);
    const allowedTools = input.allowedTools ?? defaultAllowed;
    const now = this.#now();

    this.#sql.exec(
      `INSERT INTO session_leases (
         conversation_id, run_id, operation_id, generation, role,
         sandbox_lease_id, execution_mode, allowed_tools_json, status, created_at, updated_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'active', ?, ?)
       ON CONFLICT(conversation_id) DO UPDATE SET
         run_id = excluded.run_id,
         operation_id = excluded.operation_id,
         generation = excluded.generation,
         role = excluded.role,
         sandbox_lease_id = excluded.sandbox_lease_id,
         execution_mode = excluded.execution_mode,
         allowed_tools_json = excluded.allowed_tools_json,
         status = 'active',
         updated_at = excluded.updated_at`,
      input.conversationId,
      input.runId,
      input.operationId,
      input.generation,
      input.role,
      input.sandboxLeaseId,
      input.executionMode,
      JSON.stringify(allowedTools),
      now,
      now,
    );

    const registered = this.get(input.conversationId);
    if (!registered) {
      throw new Error(
        `failed to register session lease for conversation "${input.conversationId}"`,
      );
    }
    return registered;
  }

  get(conversationId: string): SessionLease | null {
    const row = this.#sql
      .exec<SessionLeaseRow>(
        `SELECT conversation_id, run_id, operation_id, generation, role,
                sandbox_lease_id, execution_mode, allowed_tools_json, status, created_at, updated_at
         FROM session_leases WHERE conversation_id = ?`,
        conversationId,
      )
      .toArray()[0];
    return row ? mapSessionLeaseRow(row) : null;
  }

  /**
   * ツール呼び出し時の防御的権限検証とルーティング解決。
   * 未登録・非アクティブ・許可ツール外の呼び出しを機械的に拒否する。
   */
  requireActiveForTool(conversationId: string, toolName: string): SessionLease {
    const lease = this.get(conversationId);
    if (!lease) {
      throw new Error(`no session lease registered for conversation "${conversationId}"`);
    }
    if (lease.status !== "active") {
      throw new Error(
        `session lease for conversation "${conversationId}" is no longer active (status: ${lease.status})`,
      );
    }
    if (!lease.allowedTools.includes(toolName)) {
      throw new Error(
        `tool "${toolName}" is not permitted for role "${lease.role}" in executionMode "${lease.executionMode}"`,
      );
    }
    return lease;
  }

  markCompleted(conversationId: string): void {
    this.#sql.exec(
      `UPDATE session_leases SET status = 'completed', updated_at = ?
       WHERE conversation_id = ? AND status = 'active'`,
      this.#now(),
      conversationId,
    );
  }

  markAborted(conversationId: string): void {
    this.#sql.exec(
      `UPDATE session_leases SET status = 'aborted', updated_at = ?
       WHERE conversation_id = ? AND status = 'active'`,
      this.#now(),
      conversationId,
    );
  }

  /** 指定の Sandbox リースに紐づくアクティブセッションをすべて終了状態へ遷移し、対象一覧を返す。 */
  markBySandboxLease(
    sandboxLeaseId: string,
    status: Exclude<SessionLeaseStatus, "active">,
  ): SessionLease[] {
    const active = this.listActiveBySandboxLease(sandboxLeaseId);
    if (active.length === 0) {
      return [];
    }
    this.#sql.exec(
      `UPDATE session_leases SET status = ?, updated_at = ?
       WHERE sandbox_lease_id = ? AND status = 'active'`,
      status,
      this.#now(),
      sandboxLeaseId,
    );
    return active;
  }

  listActiveBySandboxLease(sandboxLeaseId: string): SessionLease[] {
    return this.#sql
      .exec<SessionLeaseRow>(
        `SELECT conversation_id, run_id, operation_id, generation, role,
                sandbox_lease_id, execution_mode, allowed_tools_json, status, created_at, updated_at
         FROM session_leases
         WHERE sandbox_lease_id = ? AND status = 'active'
         ORDER BY created_at ASC`,
        sandboxLeaseId,
      )
      .toArray()
      .map(mapSessionLeaseRow);
  }

  listActiveByRun(runId: string): SessionLease[] {
    return this.#sql
      .exec<SessionLeaseRow>(
        `SELECT conversation_id, run_id, operation_id, generation, role,
                sandbox_lease_id, execution_mode, allowed_tools_json, status, created_at, updated_at
         FROM session_leases
         WHERE run_id = ? AND status = 'active'
         ORDER BY created_at ASC`,
        runId,
      )
      .toArray()
      .map(mapSessionLeaseRow);
  }

  listAllActive(): SessionLease[] {
    return this.#sql
      .exec<SessionLeaseRow>(
        `SELECT conversation_id, run_id, operation_id, generation, role,
                sandbox_lease_id, execution_mode, allowed_tools_json, status, created_at, updated_at
         FROM session_leases
         WHERE status = 'active'
         ORDER BY created_at ASC`,
      )
      .toArray()
      .map(mapSessionLeaseRow);
  }
}

function mapSessionLeaseRow(row: SessionLeaseRow): SessionLease {
  return {
    conversationId: row.conversation_id,
    runId: row.run_id,
    operationId: row.operation_id,
    generation: row.generation,
    role: row.role,
    sandboxLeaseId: row.sandbox_lease_id,
    executionMode: row.execution_mode,
    allowedTools: parseStringArray(row.allowed_tools_json),
    status: row.status,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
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
