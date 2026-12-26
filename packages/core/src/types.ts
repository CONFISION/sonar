/** 引擎层公共类型：工具契约与统一事件流（TUI / ACP / headless 共用同一套事件）。 */
import type { TokenUsage, ToolSpec } from "@sonar/ai";

export interface ToolContext {
  /** 当前工作目录（相对路径以此解析）。 */
  cwd: string;
  /** 取消通道（ticket 05 / 04 债 ③）：回合被中断时透传给耗时工具（如 bash 杀进程树）。 */
  signal?: AbortSignal;
}

export interface ToolResult {
  /** 是否成功。失败也作为工具结果送回模型，不抛异常。 */
  ok: boolean;
  /** 送回模型的文本（也会落到会话里）。 */
  content: string;
}

/** 内置或外部工具：schema 描述 + 执行逻辑。 */
export interface ToolDefinition extends ToolSpec {
  execute(args: Record<string, unknown>, context: ToolContext): ToolResult | Promise<ToolResult>;
}

/**
 * 上下文注入块类别：AGENTS 约定、persona 人设、skills 技能目录或压缩摘要
 * （只进会话树/上下文，绝不写成 system；ADR-0005）。
 */
export type InjectionKind = "agents" | "persona" | "skills" | "compaction";

/** 请求执行某个工具前的权限审批信息（ask 模式由 TUI 弹出 y/N 确认卡片）。 */
export interface ToolApprovalRequest {
  readonly id: string;
  readonly name: string;
  readonly arguments: string;
}

/**
 * 审批结果：true/false 表示允许/拒绝；对象形式可自定义拒绝时送回模型的文本。
 * 权限判断由声呐自己拥有（ADR-0007），不依赖外部宿主。
 */
export type ToolApprovalDecision = boolean | { readonly allow: boolean; readonly content?: string };

/** ask 模式下的工具审批回调（可异步：等待用户在 TUI 里按 y/N）。 */
export type ToolApprover = (
  request: ToolApprovalRequest,
) => ToolApprovalDecision | Promise<ToolApprovalDecision>;

/**
 * 回合事件流（统一给 TUI / ACP / --json）：
 * 文本、思考、工具调用、工具结果、用量、结束、错误。
 */
export type AgentEvent =
  | {
      /** 回合开始前写入会话树的上下文注入块（AGENTS / persona），供 TUI 展示与 --json 审计。 */
      type: "injected";
      /** 注入发生在里程第 1 步请求之前，固定记为 0。 */
      step: 0;
      /** 会话记录 id（落盘后可用于回查；无会话存储时省略）。 */
      id?: string;
      kind: InjectionKind;
      /** 可读标签（如「AGENTS.md（全局）」「人设：alice」）。 */
      label: string;
      /** 注入块原文（逐字节来自用户文件）。 */
      content: string;
    }
  | { type: "text"; step: number; delta: string }
  | { type: "thinking"; step: number; delta: string }
  | { type: "tool_call"; step: number; id: string; name: string; arguments: string }
  | {
      type: "tool_result";
      step: number;
      toolCallId: string;
      name: string;
      ok: boolean;
      content: string;
      /** 该结果是回合取消时补的「已中断」占位（不是工具真的跑出了这个结果）。 */
      aborted?: boolean;
    }
  | { type: "usage"; step: number; usage: TokenUsage }
  | {
      /**
       * 上下文压缩（ticket 09）：压缩摘要已写入会话树（append-only injected:compaction）。
       * 只在真的发生压缩时发出，不改变普通回合的事件序列。
       */
      type: "compacted";
      /** 压缩发生在第 step 步请求之前（step 从 1 开始）。 */
      step: number;
      trigger: "auto" | "manual";
      /** 写回会话树的摘要记录 id（无会话存储时省略）。 */
      id?: string;
      summary: string;
      /** 压缩前 / 压缩后上下文估算 token（与 /context 同口径）。 */
      beforeTokens: number;
      afterTokens: number;
      /** 保留的最近消息条数。 */
      keptMessages: number;
      /** 保留段起点对应的会话记录 id（全部被摘要掉时为 undefined）。 */
      keepFrom?: string;
      /** 压缩摘要请求的用量（provider 回报时）。 */
      usage?: TokenUsage;
      /** 手动压缩指令（自动压缩无此字段）。 */
      instruction?: string;
    }
  | {
      /** 压缩后的上下文状态（与状态行 / `/context` 同一口径；仅压缩后发出，避免破坏普通事件序列）。 */
      type: "context";
      step: number;
      usedTokens: number;
      estimatedTokens: number;
      breakdown: {
        readonly system: number;
        readonly injected: number;
        readonly user: number;
        readonly assistant: number;
        readonly tool: number;
        readonly total: number;
      };
      source: "usage" | "estimate";
      contextWindow?: number;
      reserveTokens: number;
      thresholdTokens?: number;
      percent?: number;
      compacted: boolean;
    }
  | { type: "aborted"; step: number; message: string }
  | {
      type: "done";
      reason: string | null;
      steps: number;
      usage: TokenUsage;
      sessionId?: string;
      sessionFile?: string;
    }
  | { type: "error"; message: string; code: string; step?: number };

/** 防死循环的默认最大步数（每步 = 一次模型请求）。 */
export const DEFAULT_MAX_STEPS = 20;
