/**
 * agent 回合循环（与 UI 无关）：
 * 发 messages → 收 provider 事件 → 若有 tool_call 则执行并追加结果 → 继续请求，
 * 直到模型不再调用工具（或达到 maxSteps 上限）。
 *
 * 提示词三层（ticket 07 / ADR-0005 / ADR-0002）：
 * - 请求里的 system 只来自调用方传入的 SYSTEM.md 原文（未传/空串则不发 system）；
 * - AGENTS / persona 作为会话树的 injected 块（非 system），请求时映射为普通上下文消息；
 * - 上下文来源 = 会话已有记录 + 本回合开始前的注入块 + 新用户输入，绝不附加代码内隐藏提示词。
 * - Skill（ticket 11）：平时只在注入块（kind="skills"）里放名称 + 一句话描述；
 *   SKILL.md 全文只在模型调用 `skill` 工具时按需进入工具结果（下一轮上下文），绝不预先塞入。
 *
 * 取消（ticket 04）：可传 `signal`（AbortSignal）。取消贯穿 provider 流式读取、
 * 步间检查与工具等待；被取消时发 `aborted` 事件后结束，不留下没有结果的
 * tool_call（会话文件保持可续写的线性链）。
 *
 * 中断补偿记录语义（ticket 05 / 04 债 ⑤，另见 docs/adr/0009-tool-abort-compensation.md）：
 * - 回合被取消时，尚未记录结果的工具调用（当前正在执行的那个 + 其后排队未执行的）
 *   都会补一条 `ok:false + aborted:true` 的 tool_result，并写入 transcript 与会话；
 *   这条补偿记录是会话链的权威结果（保证每个 tool_call 都有对应 tool 消息，可续写）。
 * - 补偿记录**不承诺回滚副作用**：对正在执行的工具，runTurn 立刻放弃等待并把 signal
 *   透传给工具（耗时工具如 bash 收到 signal 后杀掉进程树；write/edit 走原子写，
 *   要么完整落盘要么未写入），但「已中断」占位只表示回合在此停止、结果不可信，
 *   不表示工具实际没有产生任何副作用。需要副作用安全时由工具自身保证（原子写/杀树）。
 *
 * 权限审批（ticket 05）：可传 `approveTool`（ask 模式由 TUI 提供）。每个工具执行前
 * 先等待审批：拒绝（或返回 { allow: false }）时不执行工具，补一条 ok=false 的拒绝结果
 * 继续回合（保持 tool_call → tool 结果链合法）；审批等待同样可被 `signal` 取消。
 */
import { ProviderError, isAbortError, raceWithAbort, throwIfAborted } from "@sonar/ai";
import type { ChatMessage, ChatProvider, ChatRequest, ProviderEvent, TokenUsage, ToolCall } from "@sonar/ai";
import type { EffortLevel } from "@sonar/ai";
import {
  compactChatMessages,
  compactSession,
  normalizeContextWindow,
  resolveChatContextStatus,
  resolveContextStatus,
  resolveEffectiveContext,
  type ContextStatus,
} from "./context.ts";
import { collectAgentsSources, findLastInjected, resolvePersona, resolveSystemPrompt } from "./prompt.ts";
import {
  createSkillTool,
  discoverSkills,
  formatSkillCatalog,
  SKILL_CATALOG_LABEL,
  SKILL_TOOL_NAME,
} from "./skills.ts";
import type { SessionRecord, SessionStore } from "./session.ts";
import { executeToolCall, toolSpecsOf } from "./tools.ts";
import {
  DEFAULT_MAX_STEPS,
  type AgentEvent,
  type ToolApprovalDecision,
  type ToolApprover,
  type ToolDefinition,
  type ToolResult,
} from "./types.ts";

/** 被取消时 `aborted` 事件的统一消息（UI 可自行显示本地化提示）。 */
export const ABORTED_MESSAGE = "已中断当前回合。";
/** 因取消而未完成/未执行的工具调用，写入会话与事件流的结果文本。 */
export const ABORTED_TOOL_CONTENT = "工具执行已中断（回合被取消）。";
/** ask 模式下用户拒绝（或非交互模式无法确认）时，送回模型的工具结果文本。 */
export const TOOL_DENIED_CONTENT = "用户拒绝了工具执行（权限模式为 ask）；该工具未执行。";
/** `/tree` 跳到某个请求了工具但尚无结果的 assistant 节点后继续聊时，补的「未执行」结果文本。 */
export const BRANCH_PENDING_TOOL_CONTENT = "该工具调用因从会话树节点继续对话而未执行。";

export interface AgentRunOptions {
  /** 模型 provider（可注入脚本化假实现）。 */
  provider: ChatProvider;
  /** 工作目录（工具解析相对路径用）。 */
  cwd: string;
  /** 可用工具（名字唯一）；缺省没有工具。 */
  tools?: readonly ToolDefinition[];
  /** 会话存储；传入时把每条消息落盘。 */
  session?: SessionStore;
  /**
   * system prompt 原文（只由 SYSTEM.md 构成；传入前由 resolveSystemPrompt 解析）。
   * 缺省或空串不发 system message（提示词零内嵌）。
   */
  system?: string;
  /**
   * $SONAR_HOME 路径；提供时按会话树自动注入/热重载 AGENTS.md 上下文
   * （全局先、工作区根后；变化后下一回合前追加新注入块，旧块保留）。
   */
  sonarHome?: string;
  /** 选定的人设名（项目级）；只在对话开始时注入一次（人设改动通过 /reload 重新注入）。 */
  persona?: string;
  /** 最大步数（每步一次模型请求），默认 20，防死循环。 */
  maxSteps?: number;
  /** 取消通道（Esc 中断等）：取消后尽快停止并返回 aborted 事件。 */
  signal?: AbortSignal;
  /** ask 模式的权限审批回调：每个工具执行前调用；缺省视为 full-access（直接执行）。 */
  approveTool?: ToolApprover;
  /** 模型上下文窗口（token，来自 config.models[model].contextWindow）；缺省不启用自动压缩。 */
  contextWindow?: number;
  /** 输出窗口预留 token（自动压缩阈值 = contextWindow - reserveTokens），默认 4096。 */
  reserveTokens?: number;
  /** 压缩后保留最近约多少 token 的消息，默认 20000。 */
  keepRecentTokens?: number;
  /**
   * 思考强度（ticket 10 `/effort`）：core 只把抽象档位透传进 ChatRequest，
   * 协议字段映射由各 provider 负责（core 不做协议分叉）；缺省/off 不发送。
   */
  effort?: EffortLevel;
}

interface PendingToolCall {
  id?: string;
  name: string;
  arguments: string;
}

function addUsage(target: TokenUsage, delta: TokenUsage): void {
  target.inputTokens += delta.inputTokens;
  target.outputTokens += delta.outputTokens;
  target.totalTokens += delta.totalTokens;
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function isAborted(signal: AbortSignal | undefined): boolean {
  return signal?.aborted === true;
}

function abortedEvent(step: number): AgentEvent {
  return { type: "aborted", step, message: ABORTED_MESSAGE };
}

/** 把上下文状态映射为 `context` 事件（与状态行 / `/context` 同一口径）。 */
function contextEvent(status: ContextStatus, step: number): AgentEvent {
  return {
    type: "context",
    step,
    usedTokens: status.usedTokens,
    estimatedTokens: status.estimatedTokens,
    breakdown: status.breakdown,
    source: status.source,
    ...(status.contextWindow !== undefined ? { contextWindow: status.contextWindow } : {}),
    reserveTokens: status.reserveTokens,
    ...(status.thresholdTokens !== undefined ? { thresholdTokens: status.thresholdTokens } : {}),
    ...(status.percent !== undefined ? { percent: status.percent } : {}),
    compacted: status.compacted,
  };
}

/** 把审批回调的返回值归一到 { allow, content }；非布尔/非对象一律按拒绝处理。 */
function interpretApproval(decision: unknown): { allow: boolean; content?: string } {
  if (typeof decision === "boolean") return { allow: decision };
  if (typeof decision === "object" && decision !== null) {
    const raw = decision as { allow?: unknown; content?: unknown };
    if (typeof raw.allow === "boolean") {
      return typeof raw.content === "string"
        ? { allow: raw.allow, content: raw.content }
        : { allow: raw.allow };
    }
  }
  return { allow: false };
}

/** 放弃底层 provider 流：调用其 return() 触发 finally 清理；不等待（取消要立刻返回）。 */
function closeStream(iterator: AsyncIterator<ProviderEvent>): void {
  try {
    const closing = iterator.return?.();
    if (closing !== undefined) void closing.catch(() => {});
  } catch {
    // 清理失败不影响取消。
  }
}

/**
 * 为尚未执行的工具调用补上「已中断」结果（追加到 transcript 与会话），
 * 保证每个已记录的 toolCall 都有对应的 tool 结果消息。
 */
function recordInterruptedTools(
  calls: readonly ToolCall[],
  step: number,
  transcript: ChatMessage[],
  session: SessionStore | undefined,
): AgentEvent[] {
  const events: AgentEvent[] = [];
  for (const call of calls) {
    transcript.push({ role: "tool", toolCallId: call.id, name: call.name, content: ABORTED_TOOL_CONTENT });
    session?.append({
      role: "tool",
      toolCallId: call.id,
      name: call.name,
      content: ABORTED_TOOL_CONTENT,
      ok: false,
      aborted: true,
    });
    events.push({
      type: "tool_result",
      step,
      toolCallId: call.id,
      name: call.name,
      ok: false,
      content: ABORTED_TOOL_CONTENT,
      aborted: true,
    });
  }
  return events;
}

interface InjectionDraft {
  readonly kind: "agents" | "persona" | "skills";
  readonly label: string;
  readonly content: string;
}

/**
 * 计算本回合开始前要追加哪些上下文注入块（只追加有变化/尚未注入的）：
 * - AGENTS：每回合比对全局 → 工作区根源文件与会话里最后一次同源注入块；
 *   内容变化（或首次）才追加新块，旧块保留；
 * - persona：仅在对话尚未开始（会话里还没有 user 记录）时注入一次；之后靠 /reload。
 */
function collectInjectionDrafts(
  options: AgentRunOptions,
  cwd: string,
  records: readonly SessionRecord[],
  skillCatalog: string | undefined,
): InjectionDraft[] {
  const drafts: InjectionDraft[] = [];
  if (options.sonarHome !== undefined) {
    for (const source of collectAgentsSources({ cwd, sonarHome: options.sonarHome })) {
      const last = findLastInjected(records, "agents", source.label);
      if (last === undefined || last.content !== source.content) {
        drafts.push({ kind: "agents", label: source.label, content: source.content });
      }
    }
  }
  // 技能目录（ticket 11）：只有名称 + 一句话描述（无全文）；目录变化时下一回合追加新块。
  if (skillCatalog !== undefined) {
    const last = findLastInjected(records, "skills", SKILL_CATALOG_LABEL);
    if (last === undefined || last.content !== skillCatalog) {
      drafts.push({ kind: "skills", label: SKILL_CATALOG_LABEL, content: skillCatalog });
    }
  }
  if (options.persona !== undefined) {
    const conversationStarted = records.some((record) => record.role === "user");
    if (!conversationStarted) {
      const persona = resolvePersona({ cwd, name: options.persona });
      if (persona !== undefined && persona.content.trim().length > 0) {
        const last = findLastInjected(records, "persona", persona.label);
        if (last === undefined || last.content !== persona.content) {
          drafts.push({ kind: "persona", label: persona.label, content: persona.content });
        }
      }
    }
  }
  return drafts;
}

/** 会话记录 → 发给模型的对话消息（注入块映射为普通上下文 user 消息，绝不是 system）。 */
function recordToChatMessage(record: SessionRecord): ChatMessage {
  switch (record.role) {
    case "user":
      return { role: "user", content: record.content };
    case "assistant":
      return {
        role: "assistant",
        content: record.content,
        ...(record.toolCalls !== undefined && record.toolCalls.length > 0 ? { toolCalls: record.toolCalls } : {}),
      };
    case "tool":
      return {
        role: "tool",
        toolCallId: record.toolCallId ?? "",
        ...(record.name !== undefined ? { name: record.name } : {}),
        content: record.content,
      };
    case "injected":
      // 注入块是上下文而非 system（ADR-0005）：原文直传，不加代码内包装指令。
      return { role: "user", content: record.content };
    default: {
      // 防御性兜底：role 已由 SessionStore 读入白名单校验；这里再保证不会向请求体塞 undefined/null。
      const unexpected: never = record.role;
      throw new Error(`不支持的会话记录角色：${String(unexpected)}`);
    }
  }
}

/**
 * 当前分支尾巴若停在一组未完成的工具调用批次中，返回缺少结果的 call（按原 call 顺序）：
 * - tail 是带 `toolCalls` 的 assistant：整个批次都缺结果；
 * - tail 是 tool：向前找最近的带 `toolCalls` 的 assistant（同一批次），
 *   检查该 assistant 之后分支上已有的 tool 结果，只补尚未出现的兄弟 call
 *   （例如多工具批次跳到第一个 tool 节点继续聊，第二个 call 还没有结果）。
 * 其它尾巴（user / 普通 assistant）返回空数组：它们不存在可补的相邻挂起批次。
 */
function missingToolCallsForTail(branch: readonly SessionRecord[]): ToolCall[] {
  const tail = branch.at(-1);
  if (tail === undefined) return [];
  if (tail.role === "assistant") return tail.toolCalls ?? [];
  if (tail.role !== "tool") return [];
  let assistantIndex = -1;
  let assistant: SessionRecord | undefined;
  for (let index = branch.length - 2; index >= 0; index -= 1) {
    const record = branch[index]!;
    if (record.role === "assistant" && record.toolCalls !== undefined && record.toolCalls.length > 0) {
      assistantIndex = index;
      assistant = record;
      break;
    }
  }
  if (assistant === undefined || assistantIndex < 0) return [];
  const recorded = new Set<string>();
  for (let index = assistantIndex + 1; index < branch.length; index += 1) {
    const record = branch[index]!;
    if (record.role === "tool" && record.toolCallId !== undefined) recorded.add(record.toolCallId);
  }
  return assistant.toolCalls!.filter((call) => !recorded.has(call.id));
}

/**
 * 跑一个回合，返回事件流（async iterator）。
 *
 * 事件顺序：文本/思考增量（边收边发）→ 每步用量 → 工具调用 → 工具结果 → … → done；
 * provider 出错或超过 maxSteps 时发 error 后结束（不再有 done）；
 * 被 `signal` 取消时发 aborted 后结束（不再有 done）。
 */
export async function* runTurn(options: AgentRunOptions, prompt: string): AsyncGenerator<AgentEvent, void, void> {
  const { provider, cwd, session, signal } = options;
  const baseTools = options.tools ?? [];
  const maxSteps = options.maxSteps ?? DEFAULT_MAX_STEPS;
  if (!Number.isInteger(maxSteps) || maxSteps < 1) {
    throw new RangeError(`maxSteps 必须为正整数，实际为 ${JSON.stringify(options.maxSteps)}`);
  }

  // 开始前已取消：不写会话、不发请求。
  if (isAborted(signal)) {
    yield abortedEvent(0);
    return;
  }

  // Skill（ticket 11）：发现项目 + 全局技能，只取名称/描述做目录；没有技能则既不注入、
  // 也不注册 `skill` 工具。未提供 sonarHome 的嵌入式调用默认不启用（不读宿主 ~/.sonar）。
  const sonarHome = options.sonarHome;
  const skillDiscovery = sonarHome !== undefined ? discoverSkills({ cwd, sonarHome }) : undefined;
  const skillCatalog = skillDiscovery !== undefined ? formatSkillCatalog(skillDiscovery.skills) : undefined;
  let tools: readonly ToolDefinition[] = baseTools;
  if (
    sonarHome !== undefined &&
    skillDiscovery !== undefined &&
    skillDiscovery.skills.length > 0 &&
    !baseTools.some((tool) => tool.name === SKILL_TOOL_NAME)
  ) {
    tools = [...baseTools, createSkillTool({ cwd, sonarHome })];
  }
  const toolMap = new Map<string, ToolDefinition>();
  for (const tool of tools) toolMap.set(tool.name, tool);
  const toolSpecs = toolSpecsOf(tools);

  // 会话树（ticket 08）：上下文只来自当前分支 root → 当前节点，不含其它分支。
  // 若当前分支停在「请求了工具但没有结果」的位置（例如 /tree 跳到 assistant 节点，
  // 或跳到多工具批次里的非末尾 tool 节点继续），先补缺失的 ok=false 未执行结果，
  // 保持 tool_call → tool_result 链合法（append-only，旧分支不动）。
  const placeholderEvents: AgentEvent[] = [];
  if (session !== undefined) {
    for (const call of missingToolCallsForTail(session.currentBranch())) {
      session.append({
        role: "tool",
        toolCallId: call.id,
        name: call.name,
        content: BRANCH_PENDING_TOOL_CONTENT,
        ok: false,
      });
      placeholderEvents.push({
        type: "tool_result",
        step: 0,
        toolCallId: call.id,
        name: call.name,
        ok: false,
        content: BRANCH_PENDING_TOOL_CONTENT,
      });
    }
  }
  // 上下文来源 = 当前分支已有记录 + 本回合开始前的注入块 + 新用户输入（02/08 接口债）。
  const existingRecords: readonly SessionRecord[] = session === undefined ? [] : session.currentBranch();
  const injectionDrafts = collectInjectionDrafts(options, cwd, existingRecords, skillCatalog);
  const injectedEvents: AgentEvent[] = [];
  const ephemeralInjected: ChatMessage[] = [];
  for (const draft of injectionDrafts) {
    if (session !== undefined) {
      const record = session.append({
        role: "injected",
        kind: draft.kind,
        label: draft.label,
        content: draft.content,
      });
      injectedEvents.push({
        type: "injected",
        step: 0,
        id: record.id,
        kind: draft.kind,
        label: draft.label,
        content: draft.content,
      });
    } else {
      ephemeralInjected.push({ role: "user", content: draft.content });
      injectedEvents.push({
        type: "injected",
        step: 0,
        kind: draft.kind,
        label: draft.label,
        content: draft.content,
      });
    }
  }

  session?.append({ role: "user", content: prompt });
  // 事件顺序与落盘顺序一致：占位工具结果 → 注入块 → 文本流（占位仅在分支续聊缺结果时出现）。
  for (const event of placeholderEvents) yield event;
  for (const event of injectedEvents) yield event;

  // system 只由 SYSTEM.md 构成：调用方可显式传入解析好的原文；未传但提供 sonarHome 时
  // 用同一个 resolveSystemPrompt 解析（项目优先→全局→无）；绝不回退到代码内提示词。
  const systemContent =
    options.system !== undefined
      ? options.system
      : options.sonarHome !== undefined
        ? resolveSystemPrompt({ cwd, sonarHome: options.sonarHome })?.content
        : undefined;
  // 请求上下文来源：有会话时按「有效上下文」解析（压缩后 = 摘要 + 保留的最近记录 + 新记录，
  // 被摘要掉的旧历史不再进入请求）；无会话时是内存里的注入块 + 用户输入。
  const transcript: ChatMessage[] = [];
  const rebuildTranscript = (): void => {
    transcript.length = 0;
    if (systemContent !== undefined && systemContent.length > 0) {
      transcript.push({ role: "system", content: systemContent });
    }
    if (session !== undefined) {
      for (const record of resolveEffectiveContext(session.currentBranch()).records) {
        transcript.push(recordToChatMessage(record));
      }
    } else {
      transcript.push(...ephemeralInjected);
      transcript.push({ role: "user", content: prompt });
    }
  };
  rebuildTranscript();

  const totalUsage: TokenUsage = { inputTokens: 0, outputTokens: 0, totalTokens: 0 };
  /**
   * 防抖动护栏（ticket 09 审后修）：一次压缩后估算仍 >= 阈值（例如阈值极小、最后一批必留
   * 本身就装不下）时，本回合余下步骤不再自动压缩，避免每步重复打摘要请求。
   */
  let autoCompactionSuppressed = false;

  for (let step = 1; step <= maxSteps; step += 1) {
    if (isAborted(signal)) {
      yield abortedEvent(step);
      return;
    }

    // 自动压缩（ticket 09）：在下一次请求前检查上下文占用；达到阈值（窗口 - 预留输出）
    // 先用同一 provider 生成结构化摘要写回会话树，再重建请求上下文（摘要 + 最近保留）。
    const contextWindow = normalizeContextWindow(options.contextWindow);
    if (contextWindow !== undefined) {
      const status =
        session !== undefined
          ? resolveContextStatus({
              branch: session.currentBranch(),
              ...(systemContent !== undefined ? { system: systemContent } : {}),
              contextWindow,
              ...(options.reserveTokens !== undefined ? { reserveTokens: options.reserveTokens } : {}),
            })
          : resolveChatContextStatus({
              messages: transcript,
              contextWindow,
              ...(options.reserveTokens !== undefined ? { reserveTokens: options.reserveTokens } : {}),
            });
      if (
        !autoCompactionSuppressed &&
        status.thresholdTokens !== undefined &&
        status.usedTokens >= status.thresholdTokens
      ) {
        if (isAborted(signal)) {
          yield abortedEvent(step);
          return;
        }
        try {
          if (session !== undefined) {
            const result = await compactSession({
              provider,
              session,
              ...(systemContent !== undefined ? { system: systemContent } : {}),
              contextWindow,
              ...(options.reserveTokens !== undefined ? { reserveTokens: options.reserveTokens } : {}),
              ...(options.keepRecentTokens !== undefined ? { keepRecentTokens: options.keepRecentTokens } : {}),
              ...(signal !== undefined ? { signal } : {}),
            });
            rebuildTranscript();
            if (result.usage !== undefined) addUsage(totalUsage, result.usage);
            const afterStatus = resolveContextStatus({
              branch: session.currentBranch(),
              ...(systemContent !== undefined ? { system: systemContent } : {}),
              contextWindow,
              ...(options.reserveTokens !== undefined ? { reserveTokens: options.reserveTokens } : {}),
            });
            if (
              afterStatus.thresholdTokens !== undefined &&
              afterStatus.estimatedTokens >= afterStatus.thresholdTokens
            ) {
              // 压缩后仍装不下（阈值过小/最后一批必留过大）：本回合不要每步重压。
              autoCompactionSuppressed = true;
            }
            yield {
              type: "compacted",
              step,
              trigger: "auto",
              id: result.record.id,
              summary: result.summary,
              beforeTokens: result.beforeTokens,
              afterTokens: result.afterTokens,
              keptMessages: result.keptMessages,
              ...(result.keepFrom !== undefined ? { keepFrom: result.keepFrom } : {}),
              ...(result.usage !== undefined ? { usage: result.usage } : {}),
            };
            yield contextEvent(afterStatus, step);
          } else {
            const result = await compactChatMessages({
              provider,
              messages: transcript.filter((message) => message.role !== "system"),
              ...(systemContent !== undefined ? { system: systemContent } : {}),
              contextWindow,
              ...(options.reserveTokens !== undefined ? { reserveTokens: options.reserveTokens } : {}),
              ...(options.keepRecentTokens !== undefined ? { keepRecentTokens: options.keepRecentTokens } : {}),
              ...(signal !== undefined ? { signal } : {}),
            });
            const next: ChatMessage[] = [];
            if (systemContent !== undefined && systemContent.length > 0) {
              next.push({ role: "system", content: systemContent });
            }
            next.push(...result.messages);
            transcript.length = 0;
            transcript.push(...next);
            if (result.usage !== undefined) addUsage(totalUsage, result.usage);
            yield {
              type: "compacted",
              step,
              trigger: "auto",
              summary: result.summary,
              beforeTokens: result.beforeTokens,
              afterTokens: result.afterTokens,
              keptMessages: result.keptMessages,
              ...(result.usage !== undefined ? { usage: result.usage } : {}),
            };
            const afterStatus = resolveChatContextStatus({
              messages: transcript,
              contextWindow,
              ...(options.reserveTokens !== undefined ? { reserveTokens: options.reserveTokens } : {}),
              compacted: true,
            });
            if (
              afterStatus.thresholdTokens !== undefined &&
              afterStatus.estimatedTokens >= afterStatus.thresholdTokens
            ) {
              autoCompactionSuppressed = true;
            }
            yield contextEvent(afterStatus, step);
          }
        } catch (error) {
          if (isAborted(signal) || isAbortError(error)) {
            yield abortedEvent(step);
            return;
          }
          yield { type: "error", code: "compaction_error", step, message: `自动压缩失败：${errorText(error)}` };
          return;
        }
      }
    }

    let text = "";
    let finishReason: string | null = null;
    let stepUsage: TokenUsage | undefined;
    const pendingCalls = new Map<number, PendingToolCall>();

    const effortField =
      options.effort !== undefined && options.effort !== "off" ? { effort: options.effort } : {};
    const request: ChatRequest =
      toolSpecs.length > 0
        ? { messages: transcript, tools: toolSpecs, ...effortField }
        : { messages: transcript, ...effortField };

    let streamCompleted = false;
    let iterator: AsyncIterator<ProviderEvent> | undefined;
    try {
      const stream = provider.streamChat(request, signal === undefined ? undefined : { signal });
      iterator = (stream as AsyncIterable<ProviderEvent>)[Symbol.asyncIterator]();
      while (true) {
        throwIfAborted(signal);
        const next = await raceWithAbort(iterator.next(), signal);
        if (next.done === true) {
          streamCompleted = true;
          break;
        }
        const event = next.value;
        switch (event.type) {
          case "text_delta":
            if (event.delta.length > 0) {
              text += event.delta;
              yield { type: "text", step, delta: event.delta };
            }
            break;
          case "reasoning_delta":
            if (event.delta.length > 0) yield { type: "thinking", step, delta: event.delta };
            break;
          case "tool_call_delta": {
            const entry = pendingCalls.get(event.index) ?? { name: "", arguments: "" };
            if (event.id !== undefined) entry.id = event.id;
            // 兼容端点可能在每个参数分片里重复携带 function.name：只取首个非空 name，
            // 不能累加（否则会拼成 readreadread）。
            if (event.name !== undefined && entry.name === "") entry.name = event.name;
            if (event.argumentsDelta !== undefined) entry.arguments += event.argumentsDelta;
            pendingCalls.set(event.index, entry);
            break;
          }
          case "usage":
            stepUsage = event.usage;
            break;
          case "finish":
            finishReason = event.reason;
            break;
        }
      }
    } catch (error) {
      if (iterator !== undefined && !streamCompleted) closeStream(iterator);
      if (isAborted(signal) || isAbortError(error)) {
        yield abortedEvent(step);
        return;
      }
      const code = error instanceof ProviderError ? `provider_${error.kind}` : "provider_error";
      yield { type: "error", code, step, message: errorText(error) };
      return;
    }

    // 流已读完但此刻已取消：不把半截 assistant 消息写入会话。
    if (isAborted(signal)) {
      yield abortedEvent(step);
      return;
    }

    const toolCalls: ToolCall[] = [...pendingCalls.entries()]
      .sort((a, b) => a[0] - b[0])
      .map(([index, entry]) => ({
        id: entry.id ?? `call_${step}_${index}`,
        name: entry.name,
        arguments: entry.arguments,
      }));

    if (stepUsage !== undefined) {
      addUsage(totalUsage, stepUsage);
    }

    transcript.push({ role: "assistant", content: text, ...(toolCalls.length > 0 ? { toolCalls } : {}) });
    session?.append({
      role: "assistant",
      content: text,
      ...(toolCalls.length > 0 ? { toolCalls } : {}),
      ...(stepUsage !== undefined ? { usage: stepUsage } : {}),
      ...(finishReason !== null ? { finishReason } : {}),
    });

    if (stepUsage !== undefined) {
      yield { type: "usage", step, usage: stepUsage };
    }

    if (toolCalls.length === 0) {
      // 04 债 ①：`yield usage` 到 `done` 之间有个窄窗 —— 消费方收到 usage 后立刻取消时，
      // 不能误发 done；这里补一次取消检查，走 aborted 事件。
      // （有工具调用的分支不在这里返回：下面的工具循环会先补「已中断」工具结果再发 aborted，
      //   保证会话链里 assistant 的每个 tool_call 都有对应 tool 消息。）
      if (isAborted(signal)) {
        yield abortedEvent(step);
        return;
      }
      yield {
        type: "done",
        reason: finishReason,
        steps: step,
        usage: totalUsage,
        ...(session !== undefined ? { sessionId: session.id, sessionFile: session.file } : {}),
      };
      return;
    }

    if (step >= maxSteps) {
      yield {
        type: "error",
        code: "max_steps",
        step,
        message: `已达到最大步数（${maxSteps}），模型仍在请求工具调用，回合中止。`,
      };
      return;
    }

    for (const call of toolCalls) {
      yield { type: "tool_call", step, id: call.id, name: call.name, arguments: call.arguments };
    }

    for (let index = 0; index < toolCalls.length; index += 1) {
      const call = toolCalls[index]!;
      if (isAborted(signal)) {
        // 取消发生在工具之间：当前及剩余调用都补上「已中断」结果，保持会话一致。
        for (const event of recordInterruptedTools(toolCalls.slice(index), step, transcript, session)) yield event;
        yield abortedEvent(step);
        return;
      }

      if (options.approveTool !== undefined) {
        let decision: ToolApprovalDecision;
        try {
          decision = await raceWithAbort(
            Promise.resolve(options.approveTool({ id: call.id, name: call.name, arguments: call.arguments })),
            signal,
          );
        } catch (error) {
          if (isAborted(signal) || isAbortError(error)) {
            for (const event of recordInterruptedTools(toolCalls.slice(index), step, transcript, session)) yield event;
            yield abortedEvent(step);
            return;
          }
          decision = { allow: false, content: `工具审批回调出错，未执行该工具：${errorText(error)}` };
        }
        // 审批刚返回就取消：不执行工具，补「已中断」结果。
        if (isAborted(signal)) {
          for (const event of recordInterruptedTools(toolCalls.slice(index), step, transcript, session)) yield event;
          yield abortedEvent(step);
          return;
        }
        const verdict = interpretApproval(decision);
        if (!verdict.allow) {
          const content = verdict.content ?? TOOL_DENIED_CONTENT;
          const result: ToolResult = { ok: false, content };
          transcript.push({ role: "tool", toolCallId: call.id, name: call.name, content: result.content });
          session?.append({
            role: "tool",
            toolCallId: call.id,
            name: call.name,
            content: result.content,
            ok: false,
          });
          yield {
            type: "tool_result",
            step,
            toolCallId: call.id,
            name: call.name,
            ok: false,
            content: result.content,
          };
          continue;
        }
      }

      let result: ToolResult;
      try {
        const context = signal === undefined ? { cwd } : { cwd, signal };
        result = await raceWithAbort(Promise.resolve(executeToolCall(toolMap, call, context)), signal);
      } catch (error) {
        if (isAborted(signal) || isAbortError(error)) {
          for (const event of recordInterruptedTools(toolCalls.slice(index), step, transcript, session)) yield event;
          yield abortedEvent(step);
          return;
        }
        // executeToolCall 内部已兜底工具异常，这里只防意外。
        result = { ok: false, content: `工具执行出错：${errorText(error)}` };
      }

      transcript.push({ role: "tool", toolCallId: call.id, name: call.name, content: result.content });
      session?.append({
        role: "tool",
        toolCallId: call.id,
        name: call.name,
        content: result.content,
        ok: result.ok,
      });
      yield { type: "tool_result", step, toolCallId: call.id, name: call.name, ok: result.ok, content: result.content };
    }
  }
}
