import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { createModels } from "@earendil-works/pi-ai/models";
import type { FauxResponseStep } from "@earendil-works/pi-ai/providers/faux";
import {
  fauxAssistantMessage,
  fauxProvider,
  fauxText,
  fauxToolCall,
} from "@earendil-works/pi-ai/providers/faux";
import { createRegistry, Harness, MemoryStorage } from "@earendil-works/pi-durable";
import { describe, expect, it } from "vitest";

import type {
  ExecResult,
  FindingDraft,
  HarnessPorts,
  SandboxPortExecOptions,
  SandboxService,
  ToolInvocationContext,
} from "../ports.js";
import { bindSandbox } from "../ports.js";
import type { SandboxTarget } from "../sandbox-id.js";
import {
  allowedToolNamesFor,
  createReviewExtension,
  renderReviewPreamble,
  selectToolsForRole,
} from "./extension.js";

const context = BACKGROUND_CONTEXT;

function fakePorts(execResult?: ExecResult) {
  const calls: string[] = [];
  const execCalls: Array<{
    readonly command: string;
    readonly options: SandboxPortExecOptions | undefined;
    readonly argCount: number;
  }> = [];
  const reported: FindingDraft[] = [];
  const ports: HarnessPorts = {
    sandbox: {
      exec: async (...args: [string, SandboxPortExecOptions?]) => {
        const [command, options] = args;
        calls.push(`exec ${command}`);
        execCalls.push({ command, options, argCount: args.length });
        return execResult ?? { stdout: "1 failed", stderr: "", exitCode: 1 };
      },
      readFile: async (path) => {
        calls.push(`readFile ${path}`);
        return `content of ${path}`;
      },
      writeFile: async (path) => {
        calls.push(`writeFile ${path}`);
      },
      listFiles: async (path) => {
        calls.push(`listFiles ${path}`);
        return [];
      },
    },
    github: {
      getDiff: async () => {
        calls.push("getDiff");
        return "diff --git a/src/sum.ts b/src/sum.ts";
      },
    },
    findings: {
      report: async (finding) => {
        reported.push(finding);
      },
    },
  };
  return { ports, calls, execCalls, reported };
}

/** 台本どおりに応答する擬似モデルで、レビュー拡張を載せた Pi のループを 1 回走らせる。 */
async function runReview(responses: FauxResponseStep[], execResult?: ExecResult) {
  const fakes = fakePorts(execResult);
  const faux = fauxProvider();
  faux.setResponses(responses);
  const models = createModels();
  models.setProvider(faux.provider);

  const registry = createRegistry();
  registry.install(createReviewExtension(fakes.ports));

  const harness = await Harness.open(new MemoryStorage(), { models, registry }, context);
  try {
    const model = faux.getModel();
    const conversation = await harness.createConversation(
      {
        ownership: { kind: "ownerless" },
        agent: { model: { provider: model.provider, modelId: model.id } },
      },
      context,
    );
    const submission = await conversation.submit(
      { type: "input", content: "PR #1 をレビューして" },
      context,
    );
    const settled = await submission.wait(context);
    return { ...fakes, settled, pendingResponses: faux.getPendingResponseCount() };
  } finally {
    await harness.close(context);
  }
}

function toolCall(name: string, args: Parameters<typeof fauxToolCall>[1]) {
  return fauxAssistantMessage(fauxToolCall(name, args), { stopReason: "toolUse" });
}

describe("createReviewExtension", () => {
  it("Pi のループからツールが呼ばれ、指摘が FindingsPort に届く", async () => {
    const { calls, reported, settled, pendingResponses } = await runReview([
      toolCall("get_diff", {}),
      toolCall("exec", { command: "pnpm test" }),
      toolCall("report_finding", {
        path: "src/sum.ts",
        line: 3,
        severity: "major",
        title: "空配列で例外になる",
        body: "pnpm test が 1 件失敗する。",
      }),
      fauxAssistantMessage(fauxText("レビュー完了")),
    ]);

    expect(settled.status).toBe("done");
    expect(calls).toEqual(["getDiff", "exec pnpm test"]);
    expect(reported).toEqual([
      {
        path: "src/sum.ts",
        line: 3,
        severity: "major",
        title: "空配列で例外になる",
        body: "pnpm test が 1 件失敗する。",
      },
    ]);
    expect(pendingResponses).toBe(0);
  });

  it("post_review と resolve_thread はツール登録から完全除外されており呼び出せない", async () => {
    const toolResults: Array<{ toolName: string; isError: boolean }> = [];
    const { settled } = await runReview([
      toolCall("post_review", { body: "勝手に投稿" }),
      toolCall("resolve_thread", { threadId: "PRRT_1" }),
      (ctx) => {
        for (const msg of ctx.messages) {
          if (msg.role === "toolResult") {
            toolResults.push({ toolName: msg.toolName, isError: msg.isError });
          }
        }
        return fauxAssistantMessage(fauxText("書込ツールは使えない"));
      },
    ]);

    expect(settled.status).toBe("done");
    expect(toolResults).toEqual([
      { toolName: "post_review", isError: true },
      { toolName: "resolve_thread", isError: true },
    ]);
  });

  it("行番号を省いた指摘は line: null として記録する", async () => {
    const { reported } = await runReview([
      toolCall("report_finding", {
        path: "README.md",
        severity: "nit",
        title: "手順が古い",
        body: "",
      }),
      fauxAssistantMessage(fauxText("完了")),
    ]);

    expect(reported).toEqual([
      { path: "README.md", line: null, severity: "nit", title: "手順が古い", body: "" },
    ]);
  });

  it("スキーマに合わない指摘は FindingsPort に届かない", async () => {
    const { reported } = await runReview([
      toolCall("report_finding", {
        path: "src/sum.ts",
        severity: "critical",
        title: "不正な深刻度",
        body: "",
      }),
      fauxAssistantMessage(fauxText("完了")),
    ]);

    expect(reported).toEqual([]);
  });

  it("exec ツールは timeoutSeconds 指定時のみ timeoutMs を渡し、タイムアウト時は isError: true と (timed out) を返す", async () => {
    const toolResults: Array<{ isError: boolean; text: string }> = [];
    const { execCalls } = await runReview(
      [
        toolCall("exec", { command: "pnpm test" }),
        toolCall("exec", { command: "pnpm run slow-test", timeoutSeconds: 45 }),
        (ctx) => {
          for (const msg of ctx.messages) {
            if (msg.role === "toolResult") {
              const text = msg.content
                .flatMap((part) => (part.type === "text" ? [part.text] : []))
                .join("");
              toolResults.push({ isError: msg.isError, text });
            }
          }
          return fauxAssistantMessage(fauxText("タイムアウト確認"));
        },
      ],
      {
        stdout: "partial",
        stderr: "command timed out after 45000ms",
        exitCode: 124,
        timedOut: true,
      },
    );

    expect(execCalls).toEqual([
      { command: "pnpm test", options: undefined, argCount: 1 },
      { command: "pnpm run slow-test", options: { timeoutMs: 45_000 }, argCount: 2 },
    ]);
    expect(toolResults[1]).toEqual({
      isError: true,
      text: "exit code: 124 (timed out)\n--- stdout ---\npartial\n--- stderr ---\ncommand timed out after 45000ms",
    });
  });

  it("複数会話が同一 Registry 上で api.conversationId 経由で個別の Sandbox と FindingsPort へ動的ルーティングされる", async () => {
    const faux = fauxProvider();
    const models = createModels();
    models.setProvider(faux.provider);

    const portsByConversation = new Map<string, ReturnType<typeof fakePorts>>();
    const observedContexts: ToolInvocationContext[] = [];
    const registry = createRegistry();
    registry.install(
      createReviewExtension((invCtx) => {
        observedContexts.push(invCtx);
        const entry = portsByConversation.get(invCtx.conversationId);
        if (!entry) {
          throw new Error(`unknown conversationId: ${invCtx.conversationId}`);
        }
        return entry.ports;
      }),
    );

    const harness = await Harness.open(new MemoryStorage(), { models, registry }, context);
    try {
      const model = faux.getModel();
      const convA = await harness.createConversation(
        {
          ownership: { kind: "ownerless" },
          agent: { model: { provider: model.provider, modelId: model.id } },
        },
        context,
      );
      const convB = await harness.createConversation(
        {
          ownership: { kind: "ownerless" },
          agent: { model: { provider: model.provider, modelId: model.id } },
        },
        context,
      );

      const idA = String(convA.id);
      const idB = String(convB.id);
      expect(idA).not.toBe(idB);

      const fakeA = fakePorts({ stdout: "from-A", stderr: "", exitCode: 0 });
      const fakeB = fakePorts({ stdout: "from-B", stderr: "", exitCode: 0 });
      portsByConversation.set(idA, fakeA);
      portsByConversation.set(idB, fakeB);

      // 会話 A と B にそれぞれ異なるコマンド・ファイル・指摘を実行させる
      faux.setResponses([
        toolCall("read_file", { path: "a.ts" }),
        toolCall("exec", { command: "echo A" }),
        toolCall("report_finding", {
          path: "a.ts",
          line: 10,
          severity: "major",
          title: "finding A",
          body: "only in A",
        }),
        fauxAssistantMessage(fauxText("A done")),
      ]);
      const subA = await convA.submit({ type: "input", content: "review A" }, context);
      await subA.wait(context);

      faux.setResponses([
        toolCall("read_file", { path: "b.ts" }),
        toolCall("exec", { command: "echo B" }),
        toolCall("report_finding", {
          path: "b.ts",
          line: 20,
          severity: "minor",
          title: "finding B",
          body: "only in B",
        }),
        fauxAssistantMessage(fauxText("B done")),
      ]);
      const subB = await convB.submit({ type: "input", content: "review B" }, context);
      await subB.wait(context);

      expect(fakeA.calls).toEqual(["readFile a.ts", "exec echo A"]);
      expect(fakeB.calls).toEqual(["readFile b.ts", "exec echo B"]);
      expect(fakeA.reported.map((f) => f.title)).toEqual(["finding A"]);
      expect(fakeB.reported.map((f) => f.title)).toEqual(["finding B"]);
      expect(observedContexts).toEqual([
        { conversationId: idA, toolName: "read_file" },
        { conversationId: idA, toolName: "exec" },
        { conversationId: idA, toolName: "report_finding" },
        { conversationId: idB, toolName: "read_file" },
        { conversationId: idB, toolName: "exec" },
        { conversationId: idB, toolName: "report_finding" },
      ]);
    } finally {
      await harness.close(context);
    }
  });

  it("役割と実行モードでツール権限を機械的に分離し、static_only セッションでは exec / write_file を遮断する", async () => {
    expect(allowedToolNamesFor("main", "full")).toEqual([
      "get_diff",
      "read_file",
      "list_files",
      "write_file",
      "exec",
      "report_finding",
    ]);
    expect(allowedToolNamesFor("verifier", "static_only")).toEqual([
      "get_diff",
      "read_file",
      "list_files",
      "report_finding",
    ]);
    expect(allowedToolNamesFor("synthesis", "no_sandbox")).toEqual(["get_diff"]);
    expect(() => allowedToolNamesFor("synthesis", "full")).toThrow(RangeError);

    const fakes = fakePorts();
    const faux = fauxProvider();
    const models = createModels();
    models.setProvider(faux.provider);

    const registry = createRegistry();
    registry.install(createReviewExtension(fakes.ports));
    const allTools = registry
      .snapshot()
      .tools()
      .map((entry) => entry.tool);

    const staticTools = selectToolsForRole(allTools, "verifier", "static_only");
    expect(staticTools.map((t) => t.name)).toEqual([
      "get_diff",
      "read_file",
      "list_files",
      "report_finding",
    ]);
    expect(renderReviewPreamble(staticTools)).toContain("シェル実行およびファイル書き込みは禁止");
    expect(renderReviewPreamble(staticTools)).not.toContain("post_review");

    const synthTools = selectToolsForRole(allTools, "synthesis", "no_sandbox");
    expect(synthTools.map((t) => t.name)).toEqual(["get_diff"]);
    expect(renderReviewPreamble(synthTools)).toContain(
      "サンドボックス実行権限も GitHub 書込権限も",
    );

    const harness = await Harness.open(new MemoryStorage(), { models, registry }, context);
    try {
      const model = faux.getModel();
      const toolResults: Array<{ toolName: string; isError: boolean }> = [];
      faux.setResponses([
        toolCall("read_file", { path: "src/index.ts" }),
        toolCall("exec", { command: "rm -rf /" }),
        toolCall("write_file", { path: "evil.ts", content: "bad" }),
        (ctx) => {
          for (const msg of ctx.messages) {
            if (msg.role === "toolResult") {
              toolResults.push({ toolName: msg.toolName, isError: msg.isError });
            }
          }
          return fauxAssistantMessage(fauxText("static only done"));
        },
      ]);

      const conv = await harness.createConversation(
        {
          ownership: { kind: "ownerless" },
          agent: {
            model: { provider: model.provider, modelId: model.id },
            tools: staticTools,
          },
        },
        context,
      );
      const sub = await conv.submit({ type: "input", content: "static review" }, context);
      const settled = await sub.wait(context);

      expect(settled.status).toBe("done");
      expect(fakes.calls).toEqual(["readFile src/index.ts"]);
      expect(toolResults).toEqual([
        { toolName: "read_file", isError: false },
        { toolName: "exec", isError: true },
        { toolName: "write_file", isError: true },
      ]);
    } finally {
      await harness.close(context);
    }
  });
});

describe("bindSandbox", () => {
  it("SandboxTarget（物理 ID + 論理 ID）を保持し、SandboxPort 経由の egress 注入を遮断する", async () => {
    const serviceCalls: Array<{
      readonly target: SandboxTarget;
      readonly command: string;
      readonly options: unknown;
      readonly argCount: number;
    }> = [];
    const service: SandboxService = {
      exec: async (...args) => {
        const [target, command, options] = args;
        serviceCalls.push({ target, command, options, argCount: args.length });
        return { stdout: "", stderr: "", exitCode: 0 };
      },
      readFile: async () => "",
      writeFile: async () => {},
      listFiles: async () => [],
      destroy: async () => {},
    };

    const target1: SandboxTarget = {
      sandboxId: "sb-0123456789abcdef01234567-main-1",
      logicalSandboxId: "octo/repo#1:run-1:main:1",
    };
    const target2: SandboxTarget = {
      sandboxId: "sb-0123456789abcdef01234567-v0-2",
      logicalSandboxId: "octo/repo#1:run-1:v0:2",
    };

    const lockedPort = bindSandbox(service, target1);
    await lockedPort.exec("echo plain");
    await lockedPort.exec("echo inject", {
      timeoutMs: 15_000,
      egress: { profile: "install" },
    } as unknown as SandboxPortExecOptions);

    const installPort = bindSandbox(service, target2, { egress: { profile: "install" } });
    await installPort.exec("pnpm install", { timeoutMs: 180_000 });

    expect(serviceCalls).toEqual([
      { target: target1, command: "echo plain", options: undefined, argCount: 2 },
      { target: target1, command: "echo inject", options: { timeoutMs: 15_000 }, argCount: 3 },
      {
        target: target2,
        command: "pnpm install",
        options: { egress: { profile: "install" }, timeoutMs: 180_000 },
        argCount: 3,
      },
    ]);
  });
});
