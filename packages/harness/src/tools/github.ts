import { Type } from "@earendil-works/pi-ai";
import { defineTool, type ToolRegistration } from "@earendil-works/pi-durable";

import { type GitHubReadPort, type PortResolver, resolvePort } from "../ports.js";
import { text } from "./result.js";

const DIFF_OUTPUT_LIMITS = { maxBytes: 128_000, maxLines: 4_000, retain: "head" } as const;

/**
 * 読取専用の GitHub 操作（`get_diff`）のみをモデル向けツールとして露出する。
 * `post_review` / `resolve_thread` 等の書込操作は Orchestrator 専用とし、Agent ツールからは完全剥奪する。
 */
export function createGitHubTools(github: PortResolver<GitHubReadPort>): ToolRegistration[] {
  const getDiff = defineTool({
    name: "get_diff",
    description: "レビュー対象の Pull Request の差分を unified diff 形式で取得する。",
    parameters: Type.Object({}),
    replay: "safe",
    outputLimits: DIFF_OUTPUT_LIMITS,
    async execute(_args, api) {
      const port = await resolvePort(github, {
        conversationId: String(api.conversationId),
        toolName: "get_diff",
      });
      return text(await port.getDiff());
    },
  });

  return [getDiff] as ToolRegistration[];
}
