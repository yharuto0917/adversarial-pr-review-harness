import { describe, expect, it } from "vitest";

import {
  buildLogicalSandboxId,
  buildPhysicalSandboxId,
  buildSandboxTarget,
  MAX_GENERATED_PHYSICAL_SANDBOX_ID_LENGTH,
  MAX_LOGICAL_SANDBOX_ID_LENGTH,
  MAX_PHYSICAL_SANDBOX_ID_LENGTH,
  MAX_SANDBOX_SEQ,
  validateLogicalSandboxId,
  validatePhysicalSandboxId,
  validateSandboxTarget,
} from "./sandbox-id.js";

describe("sandbox-id", () => {
  it("63 文字安全（最大 51 文字）な物理 ID と論理 ID を決定論的に生成し、並列ロール間で衝突しない", async () => {
    const base = {
      repository: "yharuto0917/adversarial-pr-review-harness",
      pullNumber: 66,
      runId: "run-2026-11-28-uuid-1234567890abcdef",
    };

    const roles = [
      "step1",
      "main",
      "verifier-0",
      "verifier-1",
      "verifier-2",
      "verifier-3",
      "verifier-4",
    ];
    const ids = await Promise.all(
      roles.map((roleSlug, index) =>
        buildPhysicalSandboxId({
          ...base,
          roleSlug,
          seq: index + 1,
        }),
      ),
    );

    expect(new Set(ids).size).toBe(roles.length);
    for (const id of ids) {
      expect(id.length).toBeLessThanOrEqual(MAX_GENERATED_PHYSICAL_SANDBOX_ID_LENGTH);
      expect(id.length).toBeLessThanOrEqual(MAX_PHYSICAL_SANDBOX_ID_LENGTH);
      expect(id).toMatch(/^sb-[0-9a-f]{24}-[a-z0-9-]+-\d+$/);
    }

    // 同一入力なら同じハッシュ接頭辞を保つ
    const sameAgain = await buildPhysicalSandboxId({
      ...base,
      roleSlug: "main",
      seq: 2,
    });
    expect(sameAgain).toBe(ids[1]);

    // 最大長の roleSlug (16 文字) と最大 seq (999999) でも 51 文字以内
    const maxId = await buildPhysicalSandboxId({
      ...base,
      roleSlug: "a".repeat(16),
      seq: MAX_SANDBOX_SEQ,
    });
    expect(maxId.length).toBe(MAX_GENERATED_PHYSICAL_SANDBOX_ID_LENGTH);
  });

  it("異なる PR や runId ではハッシュ部分が異なり衝突しない", async () => {
    const id1 = await buildPhysicalSandboxId({
      repository: "octo/repo",
      pullNumber: 1,
      runId: "run-1",
      roleSlug: "main",
      seq: 1,
    });
    const id2 = await buildPhysicalSandboxId({
      repository: "octo/repo",
      pullNumber: 1,
      runId: "run-2",
      roleSlug: "main",
      seq: 1,
    });
    const id3 = await buildPhysicalSandboxId({
      repository: "octo/repo",
      pullNumber: 2,
      runId: "run-1",
      roleSlug: "main",
      seq: 1,
    });
    expect(new Set([id1, id2, id3]).size).toBe(3);
  });

  it("buildSandboxTarget は物理 ID と監査ログ用論理 ID を分離して返す", async () => {
    const target = await buildSandboxTarget({
      repository: "octo/repo",
      pullNumber: 42,
      runId: "del-1",
      roleSlug: "v0",
      seq: 3,
    });

    expect(target.sandboxId).toMatch(/^sb-[0-9a-f]{24}-v0-3$/);
    expect(target.logicalSandboxId).toBe("octo/repo#42:del-1:v0:3");
    expect(validateSandboxTarget(target)).toEqual(target);
  });

  it("論理 ID が 256 文字を超える場合は末尾の roleSlug:seq を保持して 256 文字以内に収める", () => {
    const logical = buildLogicalSandboxId({
      repository: `${"a".repeat(80)}/${"b".repeat(80)}`,
      pullNumber: 999,
      runId: "r".repeat(120),
      roleSlug: "verifier-4",
      seq: 42,
    });
    expect(logical.length).toBe(MAX_LOGICAL_SANDBOX_ID_LENGTH);
    expect(logical.endsWith(":verifier-4:42")).toBe(true);
    expect(validateLogicalSandboxId(logical)).toBe(logical);
  });

  it("validatePhysicalSandboxId は 64 文字 ID・大文字・前後ハイフン・予約語を切り詰めず拒否する", () => {
    expect(validatePhysicalSandboxId("verify")).toBe("verify");
    expect(validatePhysicalSandboxId("pr-42")).toBe("pr-42");
    expect(validatePhysicalSandboxId("a".repeat(63))).toBe("a".repeat(63));

    expect(() => validatePhysicalSandboxId("")).toThrow(RangeError);
    expect(() => validatePhysicalSandboxId("a".repeat(64))).toThrow(RangeError);
    expect(() => validatePhysicalSandboxId("MySandbox")).toThrow(RangeError);
    expect(() => validatePhysicalSandboxId("-leading")).toThrow(RangeError);
    expect(() => validatePhysicalSandboxId("trailing-")).toThrow(RangeError);
    expect(() => validatePhysicalSandboxId("has.dot")).toThrow(RangeError);
    expect(() => validatePhysicalSandboxId("admin")).toThrow(RangeError);
    expect(() => validatePhysicalSandboxId("cloudflare")).toThrow(RangeError);
  });

  it("不正なコンポーネント入力や制御文字を拒否する", async () => {
    await expect(
      buildPhysicalSandboxId({
        repository: "../bad/repo",
        pullNumber: 1,
        runId: "run-1",
        roleSlug: "main",
        seq: 1,
      }),
    ).rejects.toThrow(RangeError);
    await expect(
      buildPhysicalSandboxId({
        repository: "octo/repo",
        pullNumber: 0,
        runId: "run-1",
        roleSlug: "main",
        seq: 1,
      }),
    ).rejects.toThrow(RangeError);
    await expect(
      buildPhysicalSandboxId({
        repository: "octo/repo",
        pullNumber: 1,
        runId: "run-1",
        roleSlug: "a".repeat(17),
        seq: 1,
      }),
    ).rejects.toThrow(RangeError);
    await expect(
      buildPhysicalSandboxId({
        repository: "octo/repo",
        pullNumber: 1,
        runId: "run-1",
        roleSlug: "main",
        seq: MAX_SANDBOX_SEQ + 1,
      }),
    ).rejects.toThrow(RangeError);
    expect(() => validateLogicalSandboxId("line1\nline2")).toThrow(RangeError);
    expect(() => validateLogicalSandboxId("   ")).toThrow(RangeError);
  });
});
