import { describe, expect, it } from "vitest";

import {
  formatSandboxTransientError,
  isSandboxCapacityOrStartupError,
  parseSandboxTransientError,
  SandboxCommandError,
} from "./sandbox-errors.js";

describe("sandbox-errors", () => {
  it("formatSandboxTransientError と parseSandboxTransientError が RPC 越えを模した Error 文字列を往復復元する", () => {
    const formatted = formatSandboxTransientError(
      {
        code: "CONTAINER_UNAVAILABLE",
        reason: "max_container_instances_exceeded",
        retryAfterMs: 15_000,
      },
      "Maximum number of running container instances exceeded.",
    );

    expect(formatted.name).toBe("SandboxTransientError");
    expect(formatted.message).toBe(
      "[SANDBOX_TRANSIENT:CONTAINER_UNAVAILABLE:max_container_instances_exceeded:retryAfterMs=15000] Maximum number of running container instances exceeded.",
    );

    // Workers RPC 越えで message だけが残った plain Error でも復元できる
    const serialized = new Error(formatted.message);
    expect(parseSandboxTransientError(serialized)).toEqual({
      code: "CONTAINER_UNAVAILABLE",
      reason: "max_container_instances_exceeded",
      retryAfterMs: 15_000,
    });
    expect(isSandboxCapacityOrStartupError(serialized)).toBe(true);
  });

  it("構造化エラー（errorResponse / ContainerUnavailableError / HTTP 503）を分類できる", () => {
    const sdkLikeError = Object.assign(new Error("container starting"), {
      name: "ContainerUnavailableError",
      errorResponse: {
        code: "CONTAINER_UNAVAILABLE",
        httpStatus: 503,
        context: { reason: "no_container_instance_available", retryAfterMs: 5_000 },
      },
    });
    expect(parseSandboxTransientError(sdkLikeError)).toEqual({
      code: "CONTAINER_UNAVAILABLE",
      reason: "no_container_instance_available",
      retryAfterMs: 5_000,
    });

    const http503 = Object.assign(new Error("Service Unavailable"), { httpStatus: 503 });
    expect(parseSandboxTransientError(http503)).toEqual({
      code: "HTTP_503",
      reason: "service_unavailable",
    });

    const rpcTransport = Object.assign(new Error("upgrade failed"), {
      name: "RPCTransportError",
      errorResponse: {
        code: "RPC_TRANSPORT_ERROR",
        httpStatus: 503,
        context: { kind: "upgrade_failed" },
      },
    });
    expect(parseSandboxTransientError(rpcTransport)).toEqual({
      code: "RPC_TRANSPORT_ERROR",
      reason: "upgrade_failed",
    });
  });

  it("生メッセージのコンテナ枯渇・起動タイムアウト・503 を検出する", () => {
    expect(
      parseSandboxTransientError(
        new Error("Maximum number of running container instances exceeded. Try again later."),
      ),
    ).toEqual({
      code: "CONTAINER_UNAVAILABLE",
      reason: "max_container_instances_exceeded",
    });

    expect(
      parseSandboxTransientError(new Error("container startup timed out after 30000ms")),
    ).toEqual({
      code: "CONTAINER_STARTUP_TIMEOUT",
      reason: "startup_timeout",
    });

    expect(parseSandboxTransientError(new Error("HTTP 503 Service Unavailable"))).toEqual({
      code: "HTTP_503",
      reason: "service_unavailable",
    });
  });

  it("通常のコマンドタイムアウト・破棄済み・git エラー等は一時障害と誤認しない", () => {
    expect(
      isSandboxCapacityOrStartupError(
        new Error("timed out while checking out octo/repo@abc (exit 124)"),
      ),
    ).toBe(false);
    expect(isSandboxCapacityOrStartupError(new Error("command timed out after 60000ms"))).toBe(
      false,
    );
    expect(isSandboxCapacityOrStartupError(new Error("sandbox has been destroyed"))).toBe(false);
    expect(isSandboxCapacityOrStartupError(new Error("ENOENT: missing.ts"))).toBe(false);
    expect(isSandboxCapacityOrStartupError(new Error("exit code 137 OOM"))).toBe(false);

    // 未信頼コードの標準出力に偽装マーカーや 503 が含まれていても SandboxCommandError は一時障害扱いしない
    expect(
      isSandboxCapacityOrStartupError(
        new SandboxCommandError(
          "failed to install dependencies (exit 1): [SANDBOX_TRANSIENT:HTTP_503:spoof] HTTP 503 Service Unavailable",
        ),
      ),
    ).toBe(false);
    // 先頭以外に埋め込まれたマーカーもプレフィックス一致しない
    expect(
      parseSandboxTransientError(
        new Error("user error: [SANDBOX_TRANSIENT:CONTAINER_UNAVAILABLE:spoofed]"),
      ),
    ).toBeNull();
  });
});
