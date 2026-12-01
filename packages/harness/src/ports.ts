/**
 * ハーネスが外界に触れるための境界。
 * ここに Cloudflare 固有の型を持ち込まないこと（harness の移植性を保つため）。
 *
 * セッションの永続化・コンテキスト組み立て・ループ制御は Pi (pi-durable) が担うので、
 * ここに残るのは Pi のツールが呼び出す先だけ。
 */

import type { ExecutionMode, Finding } from "@repo/review-core";

import type { SandboxTarget } from "./sandbox-id.js";

export interface ExecResult {
  readonly stdout: string;
  readonly stderr: string;
  readonly exitCode: number;
  /** 実行時間の上限を超えて打ち切られたとき true。通常終了時は省略される。 */
  readonly timedOut?: boolean;
}

/**
 * サンドボックスの単一コマンド実行に適用する外向き通信ポリシー。
 * LLM ツール向けの `SandboxPort` からは指定できず、`SandboxService` 境界でのみ扱う。
 */
export type SandboxEgressPolicy =
  | { readonly profile: "locked" }
  | {
      readonly profile: "checkout";
      /** `owner/name` 形式。 */
      readonly repository: string;
      /**
       * Worker 側（ContainerProxy）でオンメモリ注入する一時的な GitHub installation token。
       * コンテナのコマンド引数・環境変数・DO 永続ストレージには残さない。
       */
      readonly githubToken?: string;
      /** true の場合、チェックアウト実行前に既存コンテナを破棄してクリーンな状態から開始する。 */
      readonly resetContainer?: boolean;
    }
  | { readonly profile: "install" };

/** LLM ツール向け境界（`SandboxPort`）から指定可能な実行オプション。 */
export interface SandboxPortExecOptions {
  /** コマンド実行時間の上限（ミリ秒）。Runner 側でプロファイル別上限にクランプされる。 */
  readonly timeoutMs?: number;
}

export interface SandboxExecOptions extends SandboxPortExecOptions {
  readonly egress?: SandboxEgressPolicy;
}

/** Agent セッションの役割。ツール権限セットの機械的分離に使う。 */
export type AgentRole = "main" | "verifier" | "synthesis" | "legacy";

/** Sandbox リースの役割。Pi セッションを持たない Step 1 決定論的実行 (`step1`) を含む。 */
export type SandboxLeaseRole = "step1" | "main" | "verifier" | "legacy";

/** Sandbox リース単位の実行モード（`@repo/review-core` の `ExecutionMode` と共通）。 */
export type SandboxLeaseExecutionMode = ExecutionMode;

/** セッション単位の実行モード。Step 5 まとめ合成などコンテナ 0 セッションでは `no_sandbox`。 */
export type SandboxExecutionMode = ExecutionMode | "no_sandbox";

/** Sandbox 起動時の依存インストール戦略。 */
export type SandboxInstallMode = "eager" | "lazy";

/** サンドボックス（fs / shell）への出口。 */
export interface SandboxPort {
  exec(command: string, options?: SandboxPortExecOptions): Promise<ExecResult>;
  readFile(path: string): Promise<string>;
  writeFile(path: string, content: string): Promise<void>;
  listFiles(path: string): Promise<string[]>;
}

/**
 * 複数のサンドボックスを物理 ID + 監査ログ用論理 ID (`SandboxTarget`) で引ける、SandboxPort のリモート版。
 * runner が RPC で公開し、orchestrator が `SandboxTarget` を束ねて `SandboxPort` として扱う。
 */
export interface SandboxService {
  exec(target: SandboxTarget, command: string, options?: SandboxExecOptions): Promise<ExecResult>;
  readFile(target: SandboxTarget, path: string): Promise<string>;
  writeFile(target: SandboxTarget, path: string, content: string): Promise<void>;
  listFiles(target: SandboxTarget, path: string): Promise<string[]>;
  destroy(target: SandboxTarget): Promise<void>;
}

/** Agent ツールに露出してよい GitHub 読取専用ポート。 */
export interface GitHubReadPort {
  getDiff(): Promise<string>;
}

/** Orchestrator 専用の GitHub 書込ポート。Agent ツールには一切露出しない。 */
export interface GitHubWritePort {
  postReview(body: string): Promise<void>;
  resolveThread(threadId: string): Promise<void>;
}

/** Orchestrator 内部向けの GitHub フルポート（Read + Write）。 */
export type GitHubPort = GitHubReadPort & GitHubWritePort;

/** fingerprint を計算する前の指摘。fingerprint は集計時に review-core が付ける。 */
export type FindingDraft = Omit<Finding, "fingerprint">;

/**
 * モデルが報告した指摘の出口。
 * 中断からの復帰で同じ報告が再実行されうるため、同一内容の再報告は無視すること。
 */
export interface FindingsPort {
  report(finding: FindingDraft): Promise<void>;
}

/** ツール実行時に Pi (`ToolExecutionApi`) から渡される会話識別子とツール名。 */
export interface ToolInvocationContext {
  readonly conversationId: string;
  readonly toolName: string;
}

/** 固定ポートまたは `conversationId` ごとの動的ポート解決関数。 */
export type PortResolver<T> = T | ((context: ToolInvocationContext) => T | Promise<T>);

/** ツールが依存するポートの束（GitHub は読取専用のみ）。 */
export interface HarnessPorts {
  readonly sandbox: SandboxPort;
  readonly github: GitHubReadPort;
  readonly findings: FindingsPort;
}

/** 固定または会話単位に動的に `HarnessPorts` を供給するプロバイダ。 */
export type HarnessPortsProvider = PortResolver<HarnessPorts>;

/** `PortResolver<T>` から実行コンテキストに対応するポートを解決する。 */
export async function resolvePort<T>(
  resolver: PortResolver<T>,
  context: ToolInvocationContext,
): Promise<T> {
  if (typeof resolver === "function") {
    return await (resolver as (ctx: ToolInvocationContext) => T | Promise<T>)(context);
  }
  return resolver;
}

/** `SandboxTarget` を固定して `SandboxService` を `SandboxPort` として扱う。 */
export function bindSandbox(
  service: SandboxService,
  target: SandboxTarget,
  defaultExecOptions?: SandboxExecOptions,
): SandboxPort {
  return {
    exec: (command, options) => {
      // SandboxPort 経由で egress が注入されないよう timeoutMs のみを明示的に取り出す
      const timeoutMs = options?.timeoutMs ?? defaultExecOptions?.timeoutMs;
      const egress = defaultExecOptions?.egress;
      if (egress === undefined && timeoutMs === undefined) {
        return service.exec(target, command);
      }
      return service.exec(target, command, {
        ...(egress !== undefined ? { egress } : {}),
        ...(timeoutMs !== undefined ? { timeoutMs } : {}),
      });
    },
    readFile: (path) => service.readFile(target, path),
    writeFile: (path, content) => service.writeFile(target, path, content),
    listFiles: (path) => service.listFiles(target, path),
  };
}
