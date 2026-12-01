/**
 * 63 文字安全な物理 sandboxId の生成・検証と、監査ログ用 logicalSandboxId との分離契約。
 *
 * `@cloudflare/sandbox` は DNS ラベル長に合わせて 1〜63 文字（小文字英数字と内部ハイフン）を要求する。
 * 物理 ID を `sb-<sha256(repo#pr:runId).slice(0,24)>-<roleSlug>-<seq>`（最大 51 文字）に固定し、
 * 切り詰めによる並列 Agent 間のコンテナ衝突を構造的に防ぐ。
 */

export const MAX_PHYSICAL_SANDBOX_ID_LENGTH = 63;
export const MAX_GENERATED_PHYSICAL_SANDBOX_ID_LENGTH = 51;
export const MAX_LOGICAL_SANDBOX_ID_LENGTH = 256;
export const MAX_ROLE_SLUG_LENGTH = 16;
export const MAX_SANDBOX_SEQ = 999_999;
export const SANDBOX_ID_PREFIX = "sb-";

const HASH_PREFIX_LENGTH = 24;
const PHYSICAL_SANDBOX_ID_PATTERN = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
const ROLE_SLUG_PATTERN = /^[a-z0-9](?:[a-z0-9-]{0,14}[a-z0-9])?$/;
const SAFE_REPOSITORY_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_.-]*\/[A-Za-z0-9][A-Za-z0-9_.-]*$/;

function hasControlChar(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) {
      return true;
    }
  }
  return false;
}

/** `@cloudflare/sandbox` の `sanitizeSandboxId` で禁止される予約語。 */
const RESERVED_SANDBOX_IDS: ReadonlySet<string> = new Set([
  "www",
  "api",
  "admin",
  "root",
  "system",
  "cloudflare",
  "workers",
]);

/**
 * Runner RPC へ渡す物理 ID と監査ログ用論理 ID のペア。
 * 両者を型で分離し、位置引数の取り違えと 63 文字切り詰めを防ぐ。
 */
export interface SandboxTarget {
  /** 物理コンテナ ID（63 文字以下・小文字 DNS ラベル安全形式）。 */
  readonly sandboxId: string;
  /** 監査ログ・運用追跡用の論理 ID（例: `owner/repo#42:run-1:verifier-0:3`）。 */
  readonly logicalSandboxId: string;
}

export interface SandboxIdComponents {
  /** `owner/name` 形式のリポジトリ名。 */
  readonly repository: string;
  /** Pull Request 番号（正の整数）。 */
  readonly pullNumber: number;
  /** レビュー実行 ID（runId / deliveryId）。 */
  readonly runId: string;
  /** 物理 ID 用のロールスラッグ（例: `step1`, `main`, `v0`..`v4`, `verifier-0`）。1〜16 文字。 */
  readonly roleSlug: string;
  /** DO 内で単調増加する連番（1〜999,999）。 */
  readonly seq: number;
}

/** 物理 `sandboxId` が 1〜63 文字の DNS ラベル安全形式かつ予約語でないことを検証する。 */
export function validatePhysicalSandboxId(sandboxId: string): string {
  if (
    typeof sandboxId !== "string" ||
    sandboxId.length === 0 ||
    sandboxId.length > MAX_PHYSICAL_SANDBOX_ID_LENGTH
  ) {
    throw new RangeError(
      `physical sandboxId must be 1-${MAX_PHYSICAL_SANDBOX_ID_LENGTH} characters, got length ${typeof sandboxId === "string" ? sandboxId.length : "invalid"}`,
    );
  }
  if (!PHYSICAL_SANDBOX_ID_PATTERN.test(sandboxId)) {
    throw new RangeError(
      `physical sandboxId must be a lowercase DNS label (a-z, 0-9, internal hyphens): "${sandboxId}"`,
    );
  }
  if (RESERVED_SANDBOX_IDS.has(sandboxId)) {
    throw new RangeError(`reserved physical sandboxId is not allowed: "${sandboxId}"`);
  }
  return sandboxId;
}

/** 監査ログ用 `logicalSandboxId` が非空・256 文字以下・制御文字なしであることを検証する。 */
export function validateLogicalSandboxId(logicalSandboxId: string): string {
  if (
    typeof logicalSandboxId !== "string" ||
    logicalSandboxId.trim().length === 0 ||
    logicalSandboxId.length > MAX_LOGICAL_SANDBOX_ID_LENGTH
  ) {
    throw new RangeError(
      `logicalSandboxId must be 1-${MAX_LOGICAL_SANDBOX_ID_LENGTH} non-empty characters`,
    );
  }
  if (hasControlChar(logicalSandboxId)) {
    throw new RangeError("logicalSandboxId must not contain control characters");
  }
  return logicalSandboxId;
}

/** `SandboxTarget` の物理 ID・論理 ID を両方検証する。 */
export function validateSandboxTarget(target: SandboxTarget): SandboxTarget {
  if (typeof target !== "object" || target === null) {
    throw new RangeError("sandbox target must be an object");
  }
  const sandboxId = validatePhysicalSandboxId(target.sandboxId);
  const logicalSandboxId = validateLogicalSandboxId(target.logicalSandboxId);
  return { sandboxId, logicalSandboxId };
}

function assertValidComponents(components: SandboxIdComponents): void {
  if (
    !SAFE_REPOSITORY_PATTERN.test(components.repository) ||
    components.repository.includes("..")
  ) {
    throw new RangeError(`invalid repository: "${components.repository}"`);
  }
  if (!Number.isInteger(components.pullNumber) || components.pullNumber <= 0) {
    throw new RangeError(`pullNumber must be a positive integer, got ${components.pullNumber}`);
  }
  if (
    typeof components.runId !== "string" ||
    components.runId.trim().length === 0 ||
    hasControlChar(components.runId)
  ) {
    throw new RangeError("runId must be a non-empty string without control characters");
  }
  if (
    components.roleSlug.length === 0 ||
    components.roleSlug.length > MAX_ROLE_SLUG_LENGTH ||
    !ROLE_SLUG_PATTERN.test(components.roleSlug)
  ) {
    throw new RangeError(
      `roleSlug must match lowercase DNS label of 1-${MAX_ROLE_SLUG_LENGTH} characters: "${components.roleSlug}"`,
    );
  }
  if (!Number.isInteger(components.seq) || components.seq < 1 || components.seq > MAX_SANDBOX_SEQ) {
    throw new RangeError(
      `sandbox seq must be an integer between 1 and ${MAX_SANDBOX_SEQ}, got ${components.seq}`,
    );
  }
}

async function sha256Hex(input: string): Promise<string> {
  const bytes = new TextEncoder().encode(input);
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join("");
}

/**
 * 63 文字安全な物理 `sandboxId`（最大 51 文字）を生成する。
 * 形式: `sb-<sha256(repo#pr:runId).slice(0,24)>-<roleSlug>-<seq>`
 */
export async function buildPhysicalSandboxId(components: SandboxIdComponents): Promise<string> {
  assertValidComponents(components);
  const key = `${components.repository}#${components.pullNumber}:${components.runId}`;
  const hashPrefix = (await sha256Hex(key)).slice(0, HASH_PREFIX_LENGTH);
  const sandboxId = `${SANDBOX_ID_PREFIX}${hashPrefix}-${components.roleSlug}-${components.seq}`;
  if (sandboxId.length > MAX_GENERATED_PHYSICAL_SANDBOX_ID_LENGTH) {
    throw new RangeError(
      `generated physical sandboxId exceeded ${MAX_GENERATED_PHYSICAL_SANDBOX_ID_LENGTH} characters: "${sandboxId}"`,
    );
  }
  return validatePhysicalSandboxId(sandboxId);
}

/**
 * 監査ログ・運用追跡用の `logicalSandboxId` を生成する。
 * 256 文字を超える場合でも末尾の `:<roleSlug>:<seq>` を保持して決定論的に収める。
 */
export function buildLogicalSandboxId(components: SandboxIdComponents): string {
  assertValidComponents(components);
  const suffix = `:${components.roleSlug}:${components.seq}`;
  const raw = `${components.repository}#${components.pullNumber}:${components.runId}${suffix}`;
  if (raw.length <= MAX_LOGICAL_SANDBOX_ID_LENGTH) {
    return validateLogicalSandboxId(raw);
  }
  const prefixBudget = MAX_LOGICAL_SANDBOX_ID_LENGTH - suffix.length - 1;
  const compacted = `${raw.slice(0, prefixBudget)}~${suffix}`;
  return validateLogicalSandboxId(compacted);
}

/** 物理 `sandboxId` と監査ログ用 `logicalSandboxId` の `SandboxTarget` をまとめて生成する。 */
export async function buildSandboxTarget(components: SandboxIdComponents): Promise<SandboxTarget> {
  const sandboxId = await buildPhysicalSandboxId(components);
  const logicalSandboxId = buildLogicalSandboxId(components);
  return { sandboxId, logicalSandboxId };
}
