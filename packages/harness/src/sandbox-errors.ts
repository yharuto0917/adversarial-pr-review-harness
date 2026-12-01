/**
 * サンドボックスのコンテナ上限枯渇（503）・起動タイムアウト等の一時障害を
 * DO RPC / Service Binding RPC 境界を越えて決定論的に伝播・判定するためのユーティリティ。
 *
 * `@cloudflare/sandbox` の `SandboxError` / `ContainerUnavailableError` は
 * `code` / `httpStatus` / `context` を prototype getter として持つため、
 * Workers RPC 境界を越えると失われる。Runner 側で標準 Error メッセージに
 * `[SANDBOX_TRANSIENT:<code>:<reason>(:retryAfterMs=<ms>)?]` プレフィックスを付与し、
 * Orchestrator 側で確実に復元する。
 */

export type SandboxTransientCode =
  | "CONTAINER_UNAVAILABLE"
  | "RPC_TRANSPORT_ERROR"
  | "PLATFORM_TRANSIENT"
  | "CONTAINER_STARTUP_TIMEOUT"
  | "HTTP_503";

export interface SandboxTransientErrorInfo {
  readonly code: SandboxTransientCode;
  readonly reason: string;
  readonly retryAfterMs?: number;
}

/**
 * コンテナ内部コマンドの決定論的失敗（非 0 終了・コマンドタイムアウト等）を表すエラー。
 * 未信頼コードの `stdout`/`stderr` に `HTTP 503` や `[SANDBOX_TRANSIENT:...]` が含まれていても、
 * コンテナ基盤の一時障害へ誤分類（偽装）されないよう明示的に区別する。
 */
export class SandboxCommandError extends Error {
  readonly isCommandFailure = true;

  constructor(message: string) {
    super(message);
    this.name = "SandboxCommandError";
  }
}

const TRANSIENT_CODES: ReadonlySet<string> = new Set<SandboxTransientCode>([
  "CONTAINER_UNAVAILABLE",
  "RPC_TRANSPORT_ERROR",
  "PLATFORM_TRANSIENT",
  "CONTAINER_STARTUP_TIMEOUT",
  "HTTP_503",
]);

const TRANSIENT_MARKER_PATTERN =
  /^\[SANDBOX_TRANSIENT:([A-Z0-9_]+):([a-zA-Z0-9_.-]+)(?::retryAfterMs=(\d+))?\]/;

const CONTAINER_UNAVAILABLE_REASON_PATTERN =
  /\b(max_container_instances_exceeded|no_container_instance_available|container_starting|container_unhealthy|container_replaced|rpc_upgrade_failed|container_unreachable)\b/i;

const MAX_INSTANCES_MESSAGE_PATTERN = /maximum number of running container instances exceeded/i;
const NO_INSTANCE_MESSAGE_PATTERN = /no container instance that can be provided/i;
const STARTUP_TIMEOUT_MESSAGE_PATTERN =
  /(?:container\s+startup\s+timed\s+out|timed\s+out\s+waiting\s+for\s+container|portReadyTimeout|instanceGetTimeout|container\s+failed\s+to\s+start\s+within)/i;
const HTTP_503_MESSAGE_PATTERN =
  /(?:\bhttp\s*503\b|\bstatus(?:\s+code)?\s*[:=]?\s*503\b|\b503\s+service\s+unavailable\b)/i;

const MAX_REASON_LENGTH = 64;
const SANITIZE_REASON_CHAR = /[^a-zA-Z0-9_.-]/g;

function sanitizeReason(reason: string | undefined): string {
  if (!reason) {
    return "unknown";
  }
  const cleaned = reason.replaceAll(SANITIZE_REASON_CHAR, "_").slice(0, MAX_REASON_LENGTH);
  return cleaned.length > 0 ? cleaned : "unknown";
}

function normalizeRetryAfterMs(value: unknown): number | undefined {
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) {
    return undefined;
  }
  return Math.ceil(value);
}

/**
 * 一時的なコンテナ枯渇・起動タイムアウト障害を、RPC 越えでも復元可能な Error へ変換する。
 */
export function formatSandboxTransientError(
  info: SandboxTransientErrorInfo,
  message: string,
): Error {
  const reason = sanitizeReason(info.reason);
  const retryAfterMs = normalizeRetryAfterMs(info.retryAfterMs);
  const retrySegment = retryAfterMs !== undefined ? `:retryAfterMs=${retryAfterMs}` : "";
  const prefix = `[SANDBOX_TRANSIENT:${info.code}:${reason}${retrySegment}]`;
  const trimmed = message.trim();
  const fullMessage = TRANSIENT_MARKER_PATTERN.test(trimmed)
    ? trimmed
    : trimmed.length > 0
      ? `${prefix} ${trimmed}`
      : prefix;
  const error = new Error(fullMessage);
  error.name = "SandboxTransientError";
  return error;
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === "object" && value !== null ? (value as Record<string, unknown>) : null;
}

function extractStructuredErrorInfo(
  record: Record<string, unknown>,
): SandboxTransientErrorInfo | null {
  const errorResponse = asRecord(record.errorResponse);
  const source = errorResponse ?? record;
  const code = source.code;
  const httpStatus =
    typeof source.httpStatus === "number"
      ? source.httpStatus
      : typeof record.httpStatus === "number"
        ? record.httpStatus
        : typeof record.status === "number"
          ? record.status
          : undefined;
  const context = asRecord(source.context) ?? asRecord(record.context);
  const retryAfterMs = normalizeRetryAfterMs(context?.retryAfterMs ?? record.retryAfterMs);
  const contextReason =
    typeof context?.reason === "string"
      ? context.reason
      : typeof context?.kind === "string"
        ? context.kind
        : undefined;

  if (code === "CONTAINER_UNAVAILABLE" || record.name === "ContainerUnavailableError") {
    return {
      code: "CONTAINER_UNAVAILABLE",
      reason: sanitizeReason(contextReason ?? "container_unavailable"),
      ...(retryAfterMs !== undefined ? { retryAfterMs } : {}),
    };
  }
  if (code === "RPC_TRANSPORT_ERROR" || record.name === "RPCTransportError") {
    return {
      code: "RPC_TRANSPORT_ERROR",
      reason: sanitizeReason(contextReason ?? "rpc_transport_error"),
      ...(retryAfterMs !== undefined ? { retryAfterMs } : {}),
    };
  }
  if (httpStatus === 503) {
    return {
      code: "HTTP_503",
      reason: sanitizeReason(contextReason ?? "service_unavailable"),
      ...(retryAfterMs !== undefined ? { retryAfterMs } : {}),
    };
  }
  return null;
}

function extractMessageFromUnknown(error: unknown): string {
  if (error instanceof Error) {
    return error.message;
  }
  const record = asRecord(error);
  if (record && typeof record.message === "string") {
    return record.message;
  }
  return typeof error === "string" ? error : "";
}

/**
 * 例外がコンテナ上限枯渇（503）・コンテナ起動タイムアウト・一時的プラットフォーム障害かを判定し、
 * 該当する場合は分類情報を返す。通常のコマンドタイムアウト（exit 124）や OOM（exit 137）等は `null`。
 */
export function parseSandboxTransientError(error: unknown): SandboxTransientErrorInfo | null {
  const record = asRecord(error);
  if (error instanceof SandboxCommandError || record?.isCommandFailure === true) {
    return null;
  }

  const message = extractMessageFromUnknown(error);

  // 1. Runner が先頭に付与した決定論的プレフィックスを最優先で復元する
  const markerMatch = TRANSIENT_MARKER_PATTERN.exec(message);
  if (markerMatch !== null) {
    const rawCode = markerMatch[1];
    const rawReason = markerMatch[2];
    const rawRetryAfter = markerMatch[3];
    if (rawCode !== undefined && TRANSIENT_CODES.has(rawCode) && rawReason !== undefined) {
      const retryAfterMs =
        rawRetryAfter !== undefined ? normalizeRetryAfterMs(Number(rawRetryAfter)) : undefined;
      return {
        code: rawCode as SandboxTransientCode,
        reason: sanitizeReason(rawReason),
        ...(retryAfterMs !== undefined ? { retryAfterMs } : {}),
      };
    }
  }

  // 2. 構造化エラー（SandboxError / ContainerUnavailableError / errorResponse / HTTP 503）
  if (record !== null) {
    const structured = extractStructuredErrorInfo(record);
    if (structured !== null) {
      return structured;
    }
    if (record.cause !== undefined) {
      const fromCause = parseSandboxTransientError(record.cause);
      if (fromCause !== null) {
        return fromCause;
      }
    }
  }

  // 3. メッセージからのフォールバック検出（モック・プラットフォーム生例外対応）
  if (message.length === 0) {
    return null;
  }
  const reasonMatch = CONTAINER_UNAVAILABLE_REASON_PATTERN.exec(message);
  if (reasonMatch?.[1] !== undefined) {
    return {
      code: "CONTAINER_UNAVAILABLE",
      reason: sanitizeReason(reasonMatch[1].toLowerCase()),
    };
  }
  if (MAX_INSTANCES_MESSAGE_PATTERN.test(message)) {
    return {
      code: "CONTAINER_UNAVAILABLE",
      reason: "max_container_instances_exceeded",
    };
  }
  if (NO_INSTANCE_MESSAGE_PATTERN.test(message)) {
    return {
      code: "CONTAINER_UNAVAILABLE",
      reason: "no_container_instance_available",
    };
  }
  if (STARTUP_TIMEOUT_MESSAGE_PATTERN.test(message)) {
    return {
      code: "CONTAINER_STARTUP_TIMEOUT",
      reason: "startup_timeout",
    };
  }
  if (HTTP_503_MESSAGE_PATTERN.test(message)) {
    return {
      code: "HTTP_503",
      reason: "service_unavailable",
    };
  }

  return null;
}

/** 例外が 503 / コンテナ枯渇 / コンテナ起動タイムアウト等の再試行対象一時障害かを返す。 */
export function isSandboxCapacityOrStartupError(error: unknown): boolean {
  return parseSandboxTransientError(error) !== null;
}
