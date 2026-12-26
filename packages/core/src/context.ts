/**
 * 上下文管理（ticket 09）：token 估算、有效上下文（压缩边界）、压缩摘要请求与落盘、
 * 与状态行 / `/context` / `/usage` 共用的统计口径。
 *
 * 估算口径（可解释、不引入新依赖）：
 * - ASCII 字符：4 个字符 ≈ 1 token（按 ASCII 字符数 / 4 向上取整）；
 * - 非 ASCII 字符（汉字、全角符号、emoji 等）：1 个字符 1 token（保守上界）；
 * - 每条消息固定 4 token（role / 分隔符 / 协议包装）；
 * - assistant 的每个 tool call 固定 8 token + 工具名与参数文本的字符估算；
 * - 工具消息额外计 4 token（toolCallId / 工具名包装）；
 * - 不把 tools schema 定义计入总量（只占很小一块，状态行/阈值以对话上下文为主）。
 *
 * 上下文预算口径（写进注释与 notes，测试锁定）：
 * - 自动压缩阈值 = contextWindow - reserveTokens（默认 reserve = 4096 token，与 Anthropic
 *   默认 max_tokens 输出窗口同量级，为下一次模型回复预留输出空间；窗口不大于预留时不启用自动压缩）；
 * - 压缩后保留最近 keepRecentTokens（默认 20000）token 的消息：从最新消息向前按「整批」累加，
 *   到 20k 预算或历史用尽（先到为准）；绝不切断 tool_call → tool_result 批次；
 *   最后一个批次（当前正在处理的用户消息 / 工具批次）即使超出预算也必留，保证压缩后能继续对话。
 * - **小窗口口径（窗口较小时保留预算受窗口/阈值约束）**：实际保留预算
 *   `effectiveKeep = min(keepRecentTokens, floor(threshold * 0.75) - summaryAllowance - systemTokens)`
 *   （`summaryAllowance = min(2048, floor(threshold / 2))` 为结构化摘要输出留头寸；
 *   threshold = contextWindow - reserveTokens）。窗口未配置或窗口不大于预留时只按 keepRecentTokens。
 *   这样摘要 + 保留 + system 的估算通常明显低于阈值且不超窗口（窗口 <= 24k 时不再保留 20k）；
 *   例：reserve=4096 时，窗口 8192 → 保留预算 1024、窗口 16384 → 7168、窗口 128000 → 仍 20000。
 *   手动 `/compact` 同口径。
 * - **防抖动护栏**：若一次压缩后估算仍 >= 阈值（例如阈值极小、最后一批必留本身就装不下），
 *   本回合余下步骤不再自动压缩，避免「刚压完、上下文没变小又每步重压」。
 *
 * 提示词红线（ADR-0002）：
 * - 压缩摘要由「同一个 provider 的专用请求」生成（不带 tools、不带 system）；
 * - 压缩指令是 user-role 文本（本文件导出、可审计、可测），绝不塞进正常请求的 system；
 * - 摘要正文只是会话树里的 injected 记录（kind="compaction"），可 `/tree` / 导出查看；
 * - 正常请求的 system 仍只来自 SYSTEM.md 原文。
 */
import {
  ProviderError,
  isAbortError,
  raceWithAbort,
  throwIfAborted,
} from "@sonar/ai";
import type {
  ChatMessage,
  ChatProvider,
  ChatRequest,
  ProviderEvent,
  TokenUsage,
  ToolCall,
} from "@sonar/ai";
import type { SessionRecord, SessionStore } from "./session.ts";

/** 估算规则常量（导出便于测试与文档引用）。 */
export const TOKEN_ESTIMATE_RULES = {
  /** ASCII 字符每多少个约 1 token。 */
  asciiCharsPerToken: 4,
  /** 非 ASCII 字符每个约 1 token（保守上界）。 */
  nonAsciiCharsPerToken: 1,
  /** 每条消息的固定包装开销。 */
  messageOverheadTokens: 4,
  /** 每个工具调用的固定包装开销。 */
  toolCallOverheadTokens: 8,
  /** 工具结果消息的固定包装开销（toolCallId / 工具名）。 */
  toolMessageOverheadTokens: 4,
} as const;

/** 默认输出窗口预留 token（自动压缩阈值 = 窗口 - 预留）。 */
export const DEFAULT_OUTPUT_RESERVE_TOKENS = 4096;
/** 压缩后默认保留最近约 20k token 的消息。 */
export const DEFAULT_KEEP_RECENT_TOKENS = 20_000;
/** 摘要输出预留头寸上限（小窗口下给结构化五节摘要留位置）。 */
export const DEFAULT_SUMMARY_RESERVE_TOKENS = 2048;

/** 压缩摘要请求的 user-role 指令（透明、可审计；不进正常请求的 system）。 */
export const COMPACTION_SECTIONS = ["目标", "进展", "决定", "下一步", "改动文件"] as const;
export const COMPACTION_LABEL = "压缩摘要";
export const COMPACTION_INSTRUCTION = [
  "请把下面的对话记录压缩成一份结构化摘要，供后续继续工作使用。",
  "必须保留以下五个小节（使用二级标题），每节都要写出内容（没有则写「无」）：",
  ...COMPACTION_SECTIONS.map((section) => `## ${section}`),
  "只输出摘要正文：不要寒暄、不要调用工具、不要编造对话记录中没有出现的事实。",
].join("\n");

/** 上下文分段估算（与 TUI 状态行 / `/context` 同口径）。 */
export interface ContextBreakdown {
  readonly system: number;
  readonly injected: number;
  readonly user: number;
  readonly assistant: number;
  readonly tool: number;
  readonly total: number;
}

type BreakdownFields = Record<keyof Omit<ContextBreakdown, "total">, number>;

/** 把记录的角色归一成估算分段键。 */
function breakdownKey(role: string): keyof Omit<ContextBreakdown, "total"> {
  switch (role) {
    case "system":
      return "system";
    case "injected":
      return "injected";
    case "assistant":
      return "assistant";
    case "tool":
      return "tool";
    default:
      return "user";
  }
}

function emptyBreakdownFields(): BreakdownFields {
  return { system: 0, injected: 0, user: 0, assistant: 0, tool: 0 };
}

function finishBreakdown(fields: BreakdownFields): ContextBreakdown {
  const total = fields.system + fields.injected + fields.user + fields.assistant + fields.tool;
  return { ...fields, total };
}

/**
 * 文本 token 估算（见文件头口径）：
 * ASCII 字符数 / 4 向上取整 + 非 ASCII 字符数（每个 1 token）。
 */
export function estimateTextTokens(text: string): number {
  if (text.length === 0) return 0;
  let ascii = 0;
  let nonAscii = 0;
  for (const char of text) {
    const code = char.codePointAt(0);
    if (code !== undefined && code < 0x80) ascii += 1;
    else nonAscii += 1;
  }
  return Math.ceil(ascii / TOKEN_ESTIMATE_RULES.asciiCharsPerToken) + nonAscii;
}

function estimateAssistantTokens(content: string, toolCalls: readonly ToolCall[] | undefined): number {
  let tokens = TOKEN_ESTIMATE_RULES.messageOverheadTokens + estimateTextTokens(content);
  for (const call of toolCalls ?? []) {
    tokens +=
      TOKEN_ESTIMATE_RULES.toolCallOverheadTokens +
      estimateTextTokens(call.name) +
      estimateTextTokens(call.arguments);
  }
  return tokens;
}

/** 估算单条会话记录折算的 token（role→分段）。 */
export function estimateRecordTokens(record: SessionRecord): number {
  switch (record.role) {
    case "user":
    case "injected":
      return TOKEN_ESTIMATE_RULES.messageOverheadTokens + estimateTextTokens(record.content);
    case "assistant":
      return estimateAssistantTokens(record.content, record.toolCalls);
    case "tool":
      return (
        TOKEN_ESTIMATE_RULES.messageOverheadTokens +
        TOKEN_ESTIMATE_RULES.toolMessageOverheadTokens +
        estimateTextTokens(record.name ?? "") +
        estimateTextTokens(record.toolCallId ?? "") +
        estimateTextTokens(record.content)
      );
    default:
      return TOKEN_ESTIMATE_RULES.messageOverheadTokens + estimateTextTokens(record.content);
  }
}

/** 估算一组会话记录 + 可选 system 原文的分段 token。 */
export function estimateContextBreakdown(input: {
  system?: string;
  records: readonly SessionRecord[];
}): ContextBreakdown {
  const fields = emptyBreakdownFields();
  if (input.system !== undefined && input.system.length > 0) {
    fields.system += TOKEN_ESTIMATE_RULES.messageOverheadTokens + estimateTextTokens(input.system);
  }
  for (const record of input.records) {
    fields[breakdownKey(record.role)] += estimateRecordTokens(record);
  }
  return finishBreakdown(fields);
}

/** 估算一条 ChatMessage 的 token（无 session 的内存回合用）。 */
export function estimateChatMessageTokens(message: ChatMessage): number {
  switch (message.role) {
    case "system":
    case "user":
      return TOKEN_ESTIMATE_RULES.messageOverheadTokens + estimateTextTokens(message.content);
    case "assistant":
      return estimateAssistantTokens(message.content, message.toolCalls);
    case "tool":
      return (
        TOKEN_ESTIMATE_RULES.messageOverheadTokens +
        TOKEN_ESTIMATE_RULES.toolMessageOverheadTokens +
        estimateTextTokens(message.name ?? "") +
        estimateTextTokens(message.toolCallId) +
        estimateTextTokens(message.content)
      );
    default:
      return 0;
  }
}

/** 估算一组 ChatMessage 的分段 token（system / user / assistant / tool；injected 映射成 user）。 */
export function estimateChatMessages(messages: readonly ChatMessage[]): ContextBreakdown {
  const fields = emptyBreakdownFields();
  for (const message of messages) {
    fields[breakdownKey(message.role)] += estimateChatMessageTokens(message);
  }
  return finishBreakdown(fields);
}

/** 是否为压缩摘要记录（append-only 会话树里的 injected + kind=compaction）。 */
export function isCompactionRecord(record: SessionRecord): boolean {
  return record.role === "injected" && record.kind === "compaction";
}

/** 当前分支的有效上下文（压缩后：摘要记录 + 保留的最近记录 + 压缩点之后的新记录）。 */
export interface EffectiveContext {
  /** 请求顺序的有效记录；有压缩摘要时首条是摘要记录，旧历史不会进入请求。 */
  readonly records: readonly SessionRecord[];
  /** 最后一条压缩摘要记录（没有则 undefined）。 */
  readonly summaryRecord?: SessionRecord;
  readonly compacted: boolean;
}

/**
 * 从当前分支解析「实际进入下一次请求」的记录：
 * - 没有压缩摘要：整条分支原样返回；
 * - 有压缩摘要（取最后一条）：摘要记录置顶，其后是 keepFrom 起点到摘要点之间的保留记录
 *   （跳过更早的压缩摘要记录），再是摘要点之后追加的新记录；keepFrom 之前的旧历史不进请求
 *   （但仍保留在会话树里，可 `/tree` / 导出）。
 */
export function resolveEffectiveContext(branch: readonly SessionRecord[]): EffectiveContext {
  let lastCompaction = -1;
  for (let index = branch.length - 1; index >= 0; index -= 1) {
    if (isCompactionRecord(branch[index]!)) {
      lastCompaction = index;
      break;
    }
  }
  if (lastCompaction < 0) return { records: [...branch], compacted: false };
  const summaryRecord = branch[lastCompaction]!;
  const records: SessionRecord[] = [summaryRecord];
  const keepFrom = summaryRecord.keepFrom;
  if (keepFrom !== undefined) {
    const keepIndex = branch.findIndex((record) => record.id === keepFrom);
    if (keepIndex < 0) {
      throw new Error(`压缩摘要记录的保留边界不存在：keepFrom=${keepFrom}。`);
    }
    for (let index = keepIndex; index < lastCompaction; index += 1) {
      const record = branch[index]!;
      if (!isCompactionRecord(record)) records.push(record);
    }
  }
  for (let index = lastCompaction + 1; index < branch.length; index += 1) {
    const record = branch[index]!;
    if (!isCompactionRecord(record)) records.push(record);
  }
  return { records, summaryRecord, compacted: true };
}

/** 归一上下文窗口：必须是正有限数；否则视为未配置（不造假总数 / 不启用自动压缩）。 */
export function normalizeContextWindow(value: number | undefined): number | undefined {
  if (value === undefined || !Number.isFinite(value) || value <= 0) return undefined;
  return Math.floor(value);
}

/** 归一输出预留：缺省 / 非法回退 4096。 */
export function normalizeReserveTokens(value: number | undefined): number {
  if (value === undefined || !Number.isFinite(value) || value < 0) return DEFAULT_OUTPUT_RESERVE_TOKENS;
  return Math.floor(value);
}

/** 归一保留最近 token 预算：缺省 / 非法回退 20000。 */
export function normalizeKeepRecentTokens(value: number | undefined): number {
  if (value === undefined || !Number.isFinite(value) || value < 0) return DEFAULT_KEEP_RECENT_TOKENS;
  return Math.floor(value);
}

/**
 * 解析压缩时实际使用的保留预算（小窗口口径，见文件头注释）：
 * - 未配置窗口或窗口不大于预留输出：只按 keepRecentTokens（默认 20000）；
 * - 否则 min(keepRecentTokens, floor(threshold * 0.75) - summaryAllowance - systemTokens)，
 *   下限 0（最后一批由 planContextRetention 强制保留，预算只限制更早的历史）。
 * 手动 `/compact` 与自动压缩共用本函数（同口径）。
 */
export function resolveKeepBudget(options: {
  keepRecentTokens?: number;
  contextWindow?: number;
  reserveTokens?: number;
  /** system 提示词估算 token（会占窗口，保留预算前先扣掉）。 */
  systemTokens?: number;
}): number {
  const requested = normalizeKeepRecentTokens(options.keepRecentTokens);
  const contextWindow = normalizeContextWindow(options.contextWindow);
  const reserveTokens = normalizeReserveTokens(options.reserveTokens);
  if (contextWindow === undefined || contextWindow <= reserveTokens) return requested;
  const threshold = contextWindow - reserveTokens;
  const systemTokens = Number.isFinite(options.systemTokens)
    ? Math.max(0, Math.floor(options.systemTokens ?? 0))
    : 0;
  const summaryAllowance = Math.min(DEFAULT_SUMMARY_RESERVE_TOKENS, Math.floor(threshold / 2));
  const target = Math.floor(threshold * 0.75);
  return Math.max(0, Math.min(requested, target - summaryAllowance - systemTokens));
}

/** 状态行 / `/context` 的上下文状态（估算 + 真实 usage 优先）。 */
export interface ContextStatus {
  /** 有效上下文分段估算。 */
  readonly breakdown: ContextBreakdown;
  /** 估算总量（= breakdown.total）。 */
  readonly estimatedTokens: number;
  /** 最近一次真实 usage 折算的上下文占用（可用时）。 */
  readonly reportedTokens?: number;
  /** 展示 / 阈值判断采用的占用：优先 reportedTokens，否则 estimatedTokens。 */
  readonly usedTokens: number;
  readonly source: "usage" | "estimate";
  readonly contextWindow?: number;
  readonly reserveTokens: number;
  /** 自动压缩阈值（= 窗口 - 预留；窗口不大于预留时不启用，为 undefined）。 */
  readonly thresholdTokens?: number;
  /** 占用百分比（四舍五入整数；仅在配置了窗口时给出）。 */
  readonly percent?: number;
  readonly compacted: boolean;
  readonly summaryRecordId?: string;
}

/**
 * 解析当前分支的上下文状态：
 * - 估算总量来自有效上下文（含 system 原文，若有）；
 * - 真实 usage 优先：取有效上下文里最后一条带 usage 的 assistant 记录（压缩摘要之前的旧
 *   usage 因上下文已被压缩而失效，忽略），再加上它之后新追加消息的估算；
 * - 阈值 = contextWindow - reserveTokens（仅窗口大于预留时启用）。
 */
export function resolveContextStatus(options: {
  branch: readonly SessionRecord[];
  system?: string;
  contextWindow?: number;
  reserveTokens?: number;
}): ContextStatus {
  const contextWindow = normalizeContextWindow(options.contextWindow);
  const reserveTokens = normalizeReserveTokens(options.reserveTokens);
  const effective = resolveEffectiveContext(options.branch);
  const breakdown = estimateContextBreakdown({ system: options.system, records: effective.records });
  const branchIndex = new Map<string, number>();
  options.branch.forEach((record, index) => branchIndex.set(record.id, index));
  const summaryIndex =
    effective.summaryRecord === undefined ? -1 : (branchIndex.get(effective.summaryRecord.id) ?? -1);

  let reportedTokens: number | undefined;
  for (let index = effective.records.length - 1; index >= 0; index -= 1) {
    const record = effective.records[index]!;
    if (record.role !== "assistant" || record.usage === undefined) continue;
    if (effective.compacted && (branchIndex.get(record.id) ?? -1) <= summaryIndex) continue;
    let trailing = 0;
    for (let next = index + 1; next < effective.records.length; next += 1) {
      trailing += estimateRecordTokens(effective.records[next]!);
    }
    reportedTokens = record.usage.inputTokens + record.usage.outputTokens + trailing;
    break;
  }

  const usedTokens = reportedTokens ?? breakdown.total;
  const thresholdTokens =
    contextWindow !== undefined && contextWindow > reserveTokens ? contextWindow - reserveTokens : undefined;
  const percent = contextWindow !== undefined ? Math.round((usedTokens / contextWindow) * 100) : undefined;
  return {
    breakdown,
    estimatedTokens: breakdown.total,
    ...(reportedTokens !== undefined ? { reportedTokens } : {}),
    usedTokens,
    source: reportedTokens !== undefined ? "usage" : "estimate",
    ...(contextWindow !== undefined ? { contextWindow } : {}),
    reserveTokens,
    ...(thresholdTokens !== undefined ? { thresholdTokens } : {}),
    ...(percent !== undefined ? { percent } : {}),
    compacted: effective.compacted,
    ...(effective.summaryRecord !== undefined ? { summaryRecordId: effective.summaryRecord.id } : {}),
  };
}

/** 无 session 的内存回合状态：只按 ChatMessage 估算（没有真实 usage 记录可折算）。 */
export function resolveChatContextStatus(options: {
  messages: readonly ChatMessage[];
  contextWindow?: number;
  reserveTokens?: number;
  compacted?: boolean;
}): ContextStatus {
  const contextWindow = normalizeContextWindow(options.contextWindow);
  const reserveTokens = normalizeReserveTokens(options.reserveTokens);
  const breakdown = estimateChatMessages(options.messages);
  const thresholdTokens =
    contextWindow !== undefined && contextWindow > reserveTokens ? contextWindow - reserveTokens : undefined;
  const percent = contextWindow !== undefined ? Math.round((breakdown.total / contextWindow) * 100) : undefined;
  return {
    breakdown,
    estimatedTokens: breakdown.total,
    usedTokens: breakdown.total,
    source: "estimate",
    ...(contextWindow !== undefined ? { contextWindow } : {}),
    reserveTokens,
    ...(thresholdTokens !== undefined ? { thresholdTokens } : {}),
    ...(percent !== undefined ? { percent } : {}),
    compacted: options.compacted ?? false,
  };
}

/** 会话累计用量汇总（`/usage`）；真实 usage 来自会话记录落盘的 usage 字段。 */
export interface SessionUsageSummary {
  readonly total: TokenUsage;
  /** 带真实 usage 回报的模型请求次数（含压缩摘要请求）。 */
  readonly reportedRequests: number;
  /** 其中压缩摘要请求次数。 */
  readonly compactionRequests: number;
  /** 当前有效上下文的估算总量（上次/当前估算）。 */
  readonly lastEstimateTokens: number;
}

export function summarizeUsage(input: {
  branch: readonly SessionRecord[];
  system?: string;
  contextWindow?: number;
  reserveTokens?: number;
}): SessionUsageSummary {
  const total: TokenUsage = { inputTokens: 0, outputTokens: 0, totalTokens: 0 };
  let reportedRequests = 0;
  let compactionRequests = 0;
  for (const record of input.branch) {
    if (record.usage === undefined) continue;
    total.inputTokens += record.usage.inputTokens;
    total.outputTokens += record.usage.outputTokens;
    total.totalTokens += record.usage.totalTokens;
    reportedRequests += 1;
    if (isCompactionRecord(record)) compactionRequests += 1;
  }
  const effective = resolveEffectiveContext(input.branch).records;
  const lastEstimateTokens = estimateContextBreakdown({ system: input.system, records: effective }).total;
  return { total, reportedRequests, compactionRequests, lastEstimateTokens };
}

/** 把 token 数格式化成紧凑显示（12.3k / 128k / 999）。 */
export function formatTokenCount(tokens: number): string {
  const value = Number.isFinite(tokens) ? Math.max(0, tokens) : 0;
  if (value < 1000) return String(Math.round(value));
  const k = value / 1000;
  if (k >= 100) return `${Math.round(k)}k`;
  const rounded = Math.round(k * 10) / 10;
  return Number.isInteger(rounded) ? `${rounded}k` : `${rounded.toFixed(1)}k`;
}

// ─── 保留最近消息的规划（不切工具批次） ─────────────────────────────────────

export interface RetentionPlan {
  /** 保留的最近消息（有效上下文顺序，不含压缩摘要记录）。 */
  readonly kept: readonly SessionRecord[];
  /** 被压缩掉的记录（有效上下文顺序，含旧压缩摘要记录）；为空时摘要输入用全部有效记录。 */
  readonly dropped: readonly SessionRecord[];
  /** 保留段起点对应的会话记录 id（无保留则 undefined）。 */
  readonly keepFrom?: string;
  readonly keptTokens: number;
}

interface RetentionUnit {
  readonly records: readonly SessionRecord[];
  readonly tokens: number;
}

function unitTokens(records: readonly SessionRecord[]): number {
  let tokens = 0;
  for (const record of records) tokens += estimateRecordTokens(record);
  return tokens;
}

/**
 * 把消息切成不可拆分的「批次」：一个带 toolCalls 的 assistant 连同紧随其后的全部 tool
 * 结果是一条批次；其余消息各自一条。保留时整批进/整批出，绝不切断 tool_call→tool_result。
 */
function buildRetentionUnits(records: readonly SessionRecord[]): RetentionUnit[] {
  const units: RetentionUnit[] = [];
  let index = 0;
  while (index < records.length) {
    const record = records[index]!;
    if (record.role === "assistant" && record.toolCalls !== undefined && record.toolCalls.length > 0) {
      const group: SessionRecord[] = [record];
      let next = index + 1;
      while (next < records.length && records[next]!.role === "tool") {
        group.push(records[next]!);
        next += 1;
      }
      units.push({ records: group, tokens: unitTokens(group) });
      index = next;
      continue;
    }
    units.push({ records: [record], tokens: estimateRecordTokens(record) });
    index += 1;
  }
  return units;
}

/**
 * 从有效上下文中挑出要保留的最近消息（整批、不切工具调用）：
 * 从最新批次向前累加到 keepRecentTokens 预算（先到为准：历史用尽也算到）；最后一批必留。
 */
export function planContextRetention(
  effectiveRecords: readonly SessionRecord[],
  keepRecentTokens: number,
): RetentionPlan {
  const budget = normalizeKeepRecentTokens(keepRecentTokens);
  const conversation = effectiveRecords.filter((record) => !isCompactionRecord(record));
  const units = buildRetentionUnits(conversation);
  const keptUnits: RetentionUnit[] = [];
  let keptTokens = 0;
  for (let index = units.length - 1; index >= 0; index -= 1) {
    const unit = units[index]!;
    if (keptUnits.length === 0) {
      // 最后一批必留：否则压缩后模型看不到当前正在处理的用户消息/工具结果。
      keptUnits.unshift(unit);
      keptTokens += unit.tokens;
      continue;
    }
    if (keptTokens + unit.tokens > budget) break;
    keptUnits.unshift(unit);
    keptTokens += unit.tokens;
  }
  const kept = keptUnits.flatMap((unit) => unit.records);
  const keptIds = new Set(kept.map((record) => record.id));
  const dropped = effectiveRecords.filter((record) => !keptIds.has(record.id));
  const keepFrom = kept[0]?.id;
  return {
    kept,
    dropped,
    ...(keepFrom !== undefined ? { keepFrom } : {}),
    keptTokens,
  };
}

// ─── 压缩摘要请求（user-role，无隐藏 system） ───────────────────────────────

/** 压缩失败（中文消息，便于 TUI/CLI 直接展示）。 */
export class CompactionError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "CompactionError";
  }
}

function toolStatusLabel(record: SessionRecord): string {
  if (record.aborted === true) return "已中断";
  if (record.ok === false) return "失败";
  return "成功";
}

/** 把待压缩记录序列化成可读对话记录（透明可审计；不是隐藏提示词）。 */
export function formatTranscriptForCompaction(records: readonly SessionRecord[]): string {
  const blocks: string[] = [];
  for (const record of records) {
    if (record.role === "user") {
      blocks.push(`### 用户\n${record.content}`);
    } else if (record.role === "assistant") {
      const lines = [`### 助手`, record.content];
      for (const call of record.toolCalls ?? []) {
        lines.push(`- 工具调用：${call.name}(${call.arguments})`);
      }
      blocks.push(lines.join("\n"));
    } else if (record.role === "tool") {
      blocks.push(`### 工具（${record.name ?? "tool"}，${toolStatusLabel(record)}）\n${record.content}`);
    } else {
      const label = record.kind === "compaction" ? COMPACTION_LABEL : (record.label ?? record.kind ?? "注入块");
      blocks.push(`### 注入块（${label}）\n${record.content}`);
    }
  }
  return blocks.join("\n\n");
}

/**
 * 组装压缩请求的 user-role 文本：默认指令 + 可选用户补充指令 + 对话记录。
 * 没有 system message（压缩指令绝不成为隐藏 system prompt）。
 */
export function buildCompactionPrompt(transcript: string, instruction?: string): string {
  const extra = instruction?.trim();
  const extraBlock = extra !== undefined && extra.length > 0 ? `\n补充要求（来自用户）：${extra}\n` : "";
  return `${COMPACTION_INSTRUCTION}${extraBlock}\n<对话记录>\n${transcript}\n</对话记录>`;
}

/** 压缩请求（单一 user 消息；不带 tools、不带 system）。 */
export function buildCompactionRequest(transcript: string, instruction?: string): ChatMessage {
  return { role: "user", content: buildCompactionPrompt(transcript, instruction) };
}

export interface GeneratedCompactionSummary {
  readonly summary: string;
  readonly usage?: TokenUsage;
  readonly finishReason: string | null;
}

function closeIterator(iterator: AsyncIterator<ProviderEvent> | undefined, completed: boolean): void {
  if (iterator === undefined || completed) return;
  try {
    const closing = iterator.return?.();
    if (closing !== undefined) void closing.catch(() => {});
  } catch {
    // 清理失败不影响错误路径。
  }
}

/** 向同一 provider 发专用压缩请求（无 tools / 无 system），收集摘要文本与 usage。 */
export async function generateCompactionSummary(options: {
  provider: ChatProvider;
  transcript: string;
  instruction?: string;
  signal?: AbortSignal;
}): Promise<GeneratedCompactionSummary> {
  const request: ChatRequest = {
    messages: [buildCompactionRequest(options.transcript, options.instruction)],
  };
  let text = "";
  let usage: TokenUsage | undefined;
  let finishReason: string | null = null;
  let completed = false;
  let iterator: AsyncIterator<ProviderEvent> | undefined;
  try {
    const stream = options.provider.streamChat(
      request,
      options.signal === undefined ? undefined : { signal: options.signal },
    );
    iterator = (stream as AsyncIterable<ProviderEvent>)[Symbol.asyncIterator]();
    while (true) {
      throwIfAborted(options.signal);
      const next = await raceWithAbort(iterator.next(), options.signal);
      if (next.done === true) {
        completed = true;
        break;
      }
      const event = next.value;
      switch (event.type) {
        case "text_delta":
          text += event.delta;
          break;
        case "reasoning_delta":
        case "tool_call_delta":
          // 压缩请求不带 tools；思考/工具分片不写入摘要正文。
          break;
        case "usage":
          usage = event.usage;
          break;
        case "finish":
          finishReason = event.reason;
          break;
      }
    }
  } catch (error) {
    closeIterator(iterator, completed);
    if ((options.signal?.aborted ?? false) || isAbortError(error)) throw error;
    if (error instanceof CompactionError) throw error;
    const detail =
      error instanceof ProviderError || error instanceof Error ? error.message : String(error);
    throw new CompactionError(`压缩摘要请求失败：${detail}`);
  }
  const summary = text.trim();
  if (summary.length === 0) throw new CompactionError("压缩摘要请求未返回文本内容。");
  return {
    summary,
    ...(usage !== undefined ? { usage } : {}),
    finishReason,
  };
}

export interface CompactSessionOptions {
  provider: ChatProvider;
  session: SessionStore;
  system?: string;
  contextWindow?: number;
  reserveTokens?: number;
  keepRecentTokens?: number;
  /** `/compact <指令>` 的用户补充指令（写进 user-role 压缩请求）。 */
  instruction?: string;
  signal?: AbortSignal;
}

export interface CompactionResult {
  /** 写回会话树的压缩摘要记录（append-only injected / kind=compaction）。 */
  readonly record: SessionRecord;
  readonly summary: string;
  readonly beforeTokens: number;
  readonly afterTokens: number;
  readonly keptMessages: number;
  readonly keepFrom?: string;
  readonly usage?: TokenUsage;
  readonly instruction?: string;
}

/**
 * 压缩当前会话分支（自动压缩与 `/compact` 共用核心）：
 * 1. 解析有效上下文 → 规划保留最近的整批消息 → 其余交给同一 provider 生成结构化摘要；
 * 2. 摘要以 append-only 的 `injected:compaction` 记录写回会话树（带 keepFrom 边界与 usage，
 *    旧历史原样保留可 `/tree` / 导出）；
 * 3. 之后请求上下文 = 摘要 + 保留的最近消息（旧消息不再进入请求）。
 */
export async function compactSession(options: CompactSessionOptions): Promise<CompactionResult> {
  const branch = options.session.currentBranch();
  if (branch.length === 0) {
    throw new CompactionError("当前会话还没有可压缩的内容。");
  }
  const beforeStatus = resolveContextStatus({
    branch,
    ...(options.system !== undefined ? { system: options.system } : {}),
    ...(options.contextWindow !== undefined ? { contextWindow: options.contextWindow } : {}),
    ...(options.reserveTokens !== undefined ? { reserveTokens: options.reserveTokens } : {}),
  });
  const effective = resolveEffectiveContext(branch).records;
  const systemTokens = estimateContextBreakdown({ system: options.system, records: [] }).system;
  const keepBudget = resolveKeepBudget({
    ...(options.keepRecentTokens !== undefined ? { keepRecentTokens: options.keepRecentTokens } : {}),
    ...(options.contextWindow !== undefined ? { contextWindow: options.contextWindow } : {}),
    ...(options.reserveTokens !== undefined ? { reserveTokens: options.reserveTokens } : {}),
    systemTokens,
  });
  const plan = planContextRetention(effective, keepBudget);
  const source = plan.dropped.length > 0 ? plan.dropped : effective;
  const generated = await generateCompactionSummary({
    provider: options.provider,
    transcript: formatTranscriptForCompaction(source),
    ...(options.instruction !== undefined ? { instruction: options.instruction } : {}),
    ...(options.signal !== undefined ? { signal: options.signal } : {}),
  });
  const record = options.session.append({
    role: "injected",
    kind: "compaction",
    label: COMPACTION_LABEL,
    content: generated.summary,
    ...(plan.keepFrom !== undefined ? { keepFrom: plan.keepFrom } : {}),
    ...(generated.usage !== undefined ? { usage: generated.usage } : {}),
  });
  const afterStatus = resolveContextStatus({
    branch: options.session.currentBranch(),
    ...(options.system !== undefined ? { system: options.system } : {}),
    ...(options.contextWindow !== undefined ? { contextWindow: options.contextWindow } : {}),
    ...(options.reserveTokens !== undefined ? { reserveTokens: options.reserveTokens } : {}),
  });
  return {
    record,
    summary: generated.summary,
    beforeTokens: beforeStatus.estimatedTokens,
    afterTokens: afterStatus.estimatedTokens,
    keptMessages: plan.kept.length,
    ...(plan.keepFrom !== undefined ? { keepFrom: plan.keepFrom } : {}),
    ...(generated.usage !== undefined ? { usage: generated.usage } : {}),
    ...(options.instruction !== undefined ? { instruction: options.instruction } : {}),
  };
}

// ─── 无 session 内存回合的压缩（同一套估算/保留规则） ─────────────────────────

function chatMessagesToPseudoRecords(messages: readonly ChatMessage[]): SessionRecord[] {
  const records: SessionRecord[] = [];
  let index = 0;
  for (const message of messages) {
    if (message.role === "system") continue;
    index += 1;
    const base = {
      type: "message" as const,
      id: `mem_${index}`,
      parentId: index === 1 ? null : `mem_${index - 1}`,
      content: message.content,
      timestamp: "",
    };
    if (message.role === "assistant") {
      records.push({
        ...base,
        role: "assistant",
        ...(message.toolCalls !== undefined && message.toolCalls.length > 0
          ? { toolCalls: message.toolCalls }
          : {}),
      });
    } else if (message.role === "tool") {
      records.push({
        ...base,
        role: "tool",
        toolCallId: message.toolCallId,
        ...(message.name !== undefined ? { name: message.name } : {}),
      });
    } else {
      records.push({ ...base, role: "user" });
    }
  }
  return records;
}

function pseudoRecordToChatMessage(record: SessionRecord): ChatMessage {
  if (record.role === "assistant") {
    return {
      role: "assistant",
      content: record.content,
      ...(record.toolCalls !== undefined && record.toolCalls.length > 0 ? { toolCalls: record.toolCalls } : {}),
    };
  }
  if (record.role === "tool") {
    return {
      role: "tool",
      toolCallId: record.toolCallId ?? "",
      ...(record.name !== undefined ? { name: record.name } : {}),
      content: record.content,
    };
  }
  return { role: "user", content: record.content };
}

export interface CompactChatMessagesResult {
  readonly summary: string;
  readonly usage?: TokenUsage;
  /** 压缩后的有效消息（不含 system；首条是摘要 user 消息，其后是保留的最近消息）。 */
  readonly messages: ChatMessage[];
  readonly keptMessages: number;
  readonly beforeTokens: number;
  readonly afterTokens: number;
}

/** 无 session 内存回合的压缩：与会话压缩同一套保留规则与摘要请求格式。 */
export async function compactChatMessages(options: {
  provider: ChatProvider;
  /** 有效对话消息（不含 system）。 */
  messages: readonly ChatMessage[];
  system?: string;
  contextWindow?: number;
  reserveTokens?: number;
  keepRecentTokens?: number;
  instruction?: string;
  signal?: AbortSignal;
}): Promise<CompactChatMessagesResult> {
  const systemMessages: ChatMessage[] =
    options.system !== undefined && options.system.length > 0
      ? [{ role: "system", content: options.system }]
      : [];
  const beforeBreakdown = estimateChatMessages([...systemMessages, ...options.messages]);
  const pseudo = chatMessagesToPseudoRecords(options.messages);
  const keepBudget = resolveKeepBudget({
    ...(options.keepRecentTokens !== undefined ? { keepRecentTokens: options.keepRecentTokens } : {}),
    ...(options.contextWindow !== undefined ? { contextWindow: options.contextWindow } : {}),
    ...(options.reserveTokens !== undefined ? { reserveTokens: options.reserveTokens } : {}),
    systemTokens: beforeBreakdown.system,
  });
  const plan = planContextRetention(pseudo, keepBudget);
  const source = plan.dropped.length > 0 ? plan.dropped : pseudo;
  const generated = await generateCompactionSummary({
    provider: options.provider,
    transcript: formatTranscriptForCompaction(source),
    ...(options.instruction !== undefined ? { instruction: options.instruction } : {}),
    ...(options.signal !== undefined ? { signal: options.signal } : {}),
  });
  const messages: ChatMessage[] = [
    { role: "user", content: generated.summary },
    ...plan.kept.map(pseudoRecordToChatMessage),
  ];
  const afterBreakdown = estimateChatMessages([...systemMessages, ...messages]);
  return {
    summary: generated.summary,
    ...(generated.usage !== undefined ? { usage: generated.usage } : {}),
    messages,
    keptMessages: plan.kept.length,
    beforeTokens: beforeBreakdown.total,
    afterTokens: afterBreakdown.total,
  };
}
