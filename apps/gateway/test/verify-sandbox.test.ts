import { SELF } from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";

import { executed, executedCalls, sandboxFiles } from "./worker.js";

const authorized = { authorization: "Bearer test-admin-token" };

describe("POST /admin/sandbox/verify", () => {
  beforeEach(() => {
    executed.length = 0;
    executedCalls.length = 0;
    sandboxFiles.clear();
  });

  it("RUNNER binding 経由で writeFile / readFile / listFiles / exec を SandboxTarget 付きで呼び、結果が一致すれば 200 を返す", async () => {
    const response = await SELF.fetch("https://example.com/admin/sandbox/verify", {
      method: "POST",
      headers: authorized,
    });

    expect(response.status).toBe(200);
    const body = await response.json<{
      ok: boolean;
      sandboxId: string;
      read: string;
      files: string[];
      exec: { stdout: string; stderr: string; exitCode: number };
    }>();
    expect(body.ok).toBe(true);
    expect(body.sandboxId).toBe("verify");
    expect(body.read).toMatch(/^verified-\d+$/);
    expect(body.files).toContain("verify.txt");
    expect(body.exec).toEqual({
      stdout: body.read,
      stderr: "",
      exitCode: 0,
    });
    expect(executed).toEqual(["cat verify.txt"]);
    expect(executedCalls[0]).toMatchObject({
      sandboxId: "verify",
      logicalSandboxId: "admin-verify:verify",
    });
  });

  it("クエリで指定した sandboxId を使う", async () => {
    const response = await SELF.fetch("https://example.com/admin/sandbox/verify?sandboxId=pr-42", {
      method: "POST",
      headers: authorized,
    });

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toMatchObject({
      ok: true,
      sandboxId: "pr-42",
    });
    expect(sandboxFiles.has("pr-42")).toBe(true);
    expect(executedCalls[0]?.logicalSandboxId).toBe("admin-verify:pr-42");
  });

  it("64 文字超過・大文字・予約語・レビュー用 sb- プレフィックスの sandboxId を 400 で拒否する", async () => {
    const invalidIds = ["a".repeat(64), "UpperCase", "admin", "sb-0123456789abcdef01234567-main-1"];
    for (const id of invalidIds) {
      const response = await SELF.fetch(
        `https://example.com/admin/sandbox/verify?sandboxId=${encodeURIComponent(id)}`,
        {
          method: "POST",
          headers: authorized,
        },
      );
      expect(response.status).toBe(400);
    }
    expect(executed).toHaveLength(0);
  });
});
