import {
  defineExtension,
  type Extension,
  section,
  type ToolRegistration,
} from "@earendil-works/pi-durable";

import {
  type AgentRole,
  type HarnessPortsProvider,
  resolvePort,
  type SandboxExecutionMode,
} from "../ports.js";
import { createFindingTools } from "./findings.js";
import { createGitHubTools } from "./github.js";
import { createSandboxTools } from "./sandbox.js";

export const REVIEW_EXTENSION_NAME = "pr-review";

const FULL_REVIEW_TOOL_NAMES = [
  "get_diff",
  "read_file",
  "list_files",
  "write_file",
  "exec",
  "report_finding",
] as const;

const STATIC_ONLY_REVIEW_TOOL_NAMES = [
  "get_diff",
  "read_file",
  "list_files",
  "report_finding",
] as const;

const SYNTHESIS_TOOL_NAMES = ["get_diff"] as const;

/**
 * 役割と実行モードに対して許可されるツール名一覧を返す。
 * GitHub 書込系（`post_review` / `resolve_thread`）はどの役割にも含めない。
 */
export function allowedToolNamesFor(
  role: AgentRole,
  executionMode: SandboxExecutionMode,
): readonly string[] {
  if (role === "synthesis") {
    if (executionMode !== "no_sandbox") {
      throw new RangeError(
        `synthesis role requires executionMode "no_sandbox", got "${executionMode}"`,
      );
    }
    return SYNTHESIS_TOOL_NAMES;
  }
  if (executionMode === "no_sandbox") {
    return SYNTHESIS_TOOL_NAMES;
  }
  if (executionMode === "static_only") {
    return STATIC_ONLY_REVIEW_TOOL_NAMES;
  }
  return FULL_REVIEW_TOOL_NAMES;
}

/**
 * 登録済みツール集合から、役割と実行モードに許可されたツールのみを機械的に抽出する。
 * `pi.createConversation({ ownership: { kind: "ownerless" }, agent: { tools } })` へ渡して使う。
 */
export function selectToolsForRole(
  tools: readonly ToolRegistration[],
  role: AgentRole,
  executionMode: SandboxExecutionMode,
): ToolRegistration[] {
  const allowed = new Set(allowedToolNamesFor(role, executionMode));
  return tools.filter((tool) => allowed.has(tool.name));
}

/** セッションに付与されたツール集合に応じてシステムプロンプトを動的に組み立てる。 */
export function renderReviewPreamble(tools: readonly ToolRegistration[]): string {
  const names = new Set(tools.map((tool) => tool.name));
  const canReadSandbox = names.has("read_file") || names.has("list_files");
  const canExec = names.has("exec");
  const canReport = names.has("report_finding");

  if (canReadSandbox && canExec && canReport) {
    return `あなたは Pull Request を敵対的にレビューするレビュアーです。
作者の説明を鵜呑みにせず、変更が壊しうる箇所を自分で探して確かめてください。

進め方:
1. get_diff で差分を取得し、変更の意図と影響範囲を把握する。
2. 疑わしい箇所は read_file / list_files で周辺コードを読み、必要に応じて write_file / exec でテストや再現手順を実行して裏付けを取る。
3. 裏付けが取れた問題だけを report_finding で 1 件ずつ報告する。
4. 報告が終わったら簡潔なサマリーを返して終了する（GitHub への投稿は Orchestrator が行う）。

裏付けのない推測は報告しないでください。問題が見つからなければ、その旨をまとめて終えてください。`;
  }

  if (canReadSandbox && canReport) {
    return `あなたは Pull Request を静的解析のみで敵対的にレビューするレビュアーです。
このセッションではシェル実行およびファイル書き込みは禁止されています。

進め方:
1. get_diff で差分を取得し、変更の意図と影響範囲を把握する。
2. 疑わしい箇所は read_file / list_files で周辺コードを読み、実装上の根拠を確認する。
3. 根拠のある問題だけを report_finding で 1 件ずつ報告する。
4. 報告が終わったら簡潔なサマリーを返して終了する（GitHub への投稿は Orchestrator が行う）。

裏付けのない推測は報告しないでください。`;
  }

  return `あなたは Pull Request のレビュー結果を整理するアシスタントです。
このセッションにはサンドボックス実行権限も GitHub 書込権限も付与されていません。
与えられた入力と利用可能な読取専用ツールのみを用いて、正確かつ簡潔に回答してください。`;
}

/** 会話単位の動的ポート解決に対応したレビュー用ツール一式を生成する。 */
export function createReviewTools(ports: HarnessPortsProvider): ToolRegistration[] {
  return [
    ...createGitHubTools((ctx) => resolvePort(ports, ctx).then((resolved) => resolved.github)),
    ...createSandboxTools((ctx) => resolvePort(ports, ctx).then((resolved) => resolved.sandbox)),
    ...createFindingTools((ctx) => resolvePort(ports, ctx).then((resolved) => resolved.findings)),
  ];
}

/** レビュー用のツールとシステムプロンプトを、Pi の拡張 1 つにまとめる。 */
export function createReviewExtension(ports: HarnessPortsProvider): Extension {
  return defineExtension({
    name: REVIEW_EXTENSION_NAME,
    sections: [
      section("preamble", (input) => renderReviewPreamble(input.agent.tools), { tag: false }),
    ],
    tools: createReviewTools(ports),
  });
}
