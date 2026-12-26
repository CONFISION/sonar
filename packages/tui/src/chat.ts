/**
 * transcript 消息块（ticket 04）：用户消息、assistant 流式 Markdown、可折叠思考块、
 * 工具卡（复用 fork 的 `tool` 框线绘制）与提示行。
 *
 * 每个节点都是 `UiNode`，状态放在 signal 里：props / canvas paint 读取 signal，
 * fork 的 painter 缓存会随变化精确失效并重绘（不做整屏重绘）。
 */
import { parseToolArguments, type InjectionKind, type ToolApprovalRequest } from "@sonar/core";
import { SONAR_ZH_COPY } from "./copy.zh.ts";
import { UiNode } from "./node.ts";
import { signal, type Signal } from "./reactive.ts";
import type { Theme } from "./theme/contract.ts";
import { displayLines, shortenHome, singleLine, stripControl } from "./text/sanitize.ts";
import { padTo, replaceTabs, truncate, visibleWidth, wrap } from "./text/width.ts";

/** 工具卡折叠时保留的输出预览行数（超出部分由 Ctrl+O 展开）。 */
const TOOL_PREVIEW_LINES = 3;

// ─── 不可信文本的清洗（fork `text/sanitize.ts` 的信任边界） ───────────────────
//
// 工具输出（读到的文件内容/后续子进程输出）、模型 reasoning、provider 错误摘要都来自
// 本进程之外：上屏前必须剥掉控制符与转义序列（否则读一个带 ANSI/OSC 的文件能清屏、改
// 窗口标题、写剪贴板）、把 tab 换成空格、把 `\r` 进度覆盖收敛成最后一次写入。

/** 工具输出 → 显示行：`displayLines`（剥控制符/转义序列、`\r` 取最后一段、展开 tab、按 LF/CRLF 切行）。 */
function toolContentLines(content: string): string[] {
  return content.length === 0 ? [] : displayLines(content);
}

/** 单行安全文本（工具名 / 参数摘要）：剥控制符与转义序列、展开 tab、换行压成空格。 */
function safeInline(text: string): string {
  return singleLine(stripControl(text));
}

/** 多行 prose（提示行 / 思考正文）：剥控制符与转义序列、展开 tab，保留 `\n` 分行。 */
function safeProseLines(text: string): string[] {
  return replaceTabs(stripControl(text)).split("\n");
}

/** 用户消息：`userMessageBg` 整行底色 + 文本（与模型输出区分）。 */
export function createUserMessageNode(theme: Theme, text: string): UiNode {
  const message = `${SONAR_ZH_COPY.transcript.userPrefix}${text}`;
  return new UiNode("canvas", {
    paint: (width: number) => {
      if (width <= 0) return [];
      return wrap(message, width).map((line) =>
        theme.bg("userMessageBg", padTo(theme.fg("userMessageText", line), width)),
      );
    },
  });
}

/** 提示行（错误 / 中断提示）。 */
export function createNoticeNode(theme: Theme, message: string, tone: "error" | "warning" | "info"): UiNode {
  const text = tone === "error" ? `${SONAR_ZH_COPY.transcript.errorLabel}${message}` : message;
  const color = tone === "error" ? "error" : tone === "warning" ? "warning" : "accent";
  return new UiNode("canvas", {
    paint: (width: number) => {
      if (width <= 0) return [];
      // 错误摘要可能回显远端 HTTP 响应体：先按不可信 prose 清洗，再逐行折行。
      const rows: string[] = [];
      for (const line of safeProseLines(text)) {
        for (const part of wrap(line, width)) rows.push(truncate(theme.fg(color, part), width, ""));
      }
      return rows;
    },
  });
}

export interface ThinkingState {
  readonly text: Signal<string>;
}

export function createThinkingState(): ThinkingState {
  return { text: signal("") };
}

/**
 * 思考块：默认折叠为一行摘要（含「Ctrl+O 展开」提示），`expanded()` 为真时展开
 * 显示完整 reasoning 文本（thinkingText 着色，标题给出「Ctrl+O 折叠」提示）。
 */
export function createThinkingNode(
  theme: Theme,
  state: ThinkingState,
  expanded: () => boolean,
): UiNode {
  return new UiNode("canvas", {
    paint: (width: number) => {
      if (width <= 0) return [];
      const raw = state.text();
      if (raw.trim().length === 0) return [];
      const copy = SONAR_ZH_COPY.thinking;
      const isExpanded = expanded();
      const glyph = theme.symbols.symbol(isExpanded ? "nav.collapse" : "nav.expand");
      const hint = isExpanded ? copy.collapseHint : copy.expandHint;
      // reasoning 来自模型输出（不可信）：清洗后再上屏与计字数。
      const lines = safeProseLines(raw);
      const chars = [...lines.join("\n")].length;
      const header = `${glyph} ${copy.title} · ${chars} ${copy.unit} · ${hint}`;
      // 思考折叠摘要用 thinkingText 着色（TUI-REPLICA-SPEC §0-6）。
      const rows = [truncate(theme.fg("thinkingText", header), width, theme.symbols.ellipsis)];
      if (isExpanded) {
        for (const line of lines) {
          for (const part of wrap(line, Math.max(1, width - 2))) {
            rows.push(truncate(theme.fg("thinkingText", `  ${part}`), width, ""));
          }
        }
      }
      return rows;
    },
  });
}

export interface AssistantState {
  readonly text: Signal<string>;
  readonly streaming: Signal<boolean>;
}

export function createAssistantState(): AssistantState {
  return { text: signal(""), streaming: signal(true) };
}

/** assistant 文本：复用 fork 的 Markdown 绘制（流式更新同一块）。 */
export function createAssistantNode(state: AssistantState): UiNode {
  return new UiNode("md", {
    text: () => state.text(),
    stream: () => state.streaming(),
  });
}

// ─── 上下文注入块（AGENTS / persona，ticket 07） ─────────────────────────────

export interface InjectionState {
  readonly kind: InjectionKind;
  readonly label: string;
  readonly content: string;
}

/**
 * 注入块：与思考块/工具卡同样默认折叠为一行摘要（「注入块 · 标签 · N 行 · 折叠提示」），
 * Ctrl+O 展开显示注入原文；全部透明可审计（提示词零内嵌）。
 */
export function createInjectionNode(theme: Theme, state: InjectionState, expanded: () => boolean): UiNode {
  return new UiNode("canvas", {
    paint: (width: number) => {
      if (width <= 0) return [];
      const copy = SONAR_ZH_COPY.injection;
      const isExpanded = expanded();
      const glyph = theme.symbols.symbol(isExpanded ? "nav.collapse" : "nav.expand");
      const hint = isExpanded ? copy.collapseHint : copy.expandHint;
      const lines = safeProseLines(state.content);
      const header = `${glyph} ${copy.title(state.label)} · ${copy.linesLabel(lines.length)} · ${hint}`;
      const rows = [truncate(theme.style("dim", header), width, theme.symbols.ellipsis)];
      if (isExpanded) {
        for (const line of lines) {
          for (const part of wrap(line, Math.max(1, width - 2))) {
            rows.push(truncate(theme.fg("toolOutput", `  ${part}`), width, ""));
          }
        }
      }
      return rows;
    },
  });
}

/**
 * `/system` 输出块：直接呈现实际发送的 system 原文（所见即所发），不加标签或改写；
 * 正常文本按屏幕宽度折行。（空内容由调用方提示「未配置 SYSTEM」，不进本节点。）
 */
export function createSystemOutputNode(theme: Theme, content: string): UiNode {
  return new UiNode("canvas", {
    paint: (width: number) => {
      if (width <= 0) return [];
      const rows: string[] = [];
      for (const line of safeProseLines(content)) {
        const parts = line.length === 0 ? [""] : wrap(line, width);
        for (const part of parts) rows.push(truncate(theme.fg("toolOutput", part), width, ""));
      }
      return rows;
    },
  });
}

export type ToolStatus = "running" | "done" | "error" | "cancelled";

/** Write/Edit 工具卡的 diff 行（行号 + diff 角色着色）。 */
export interface ToolDiffLine {
  readonly kind: "added" | "removed" | "context";
  readonly lineNo: number;
  readonly text: string;
}

export interface ToolState {
  readonly name: string;
  readonly target: string;
  /** Write/Edit 参数可解析成 diff 行时给出（折叠预览 & 展开都用它）。 */
  readonly diffLines?: readonly ToolDiffLine[];
  readonly status: Signal<ToolStatus>;
  readonly content: Signal<string>;
}

/** 从工具参数里拼出 Write/Edit 的 diff 行（内容不可信：先剥控制符/转义并展开 tab）。 */
function buildToolDiffLines(name: string, rawArguments: string): readonly ToolDiffLine[] | undefined {
  const parsed = parseToolArguments(rawArguments);
  if (!parsed.ok) return undefined;
  const args = parsed.value;
  if (name === "write") {
    const content = args["content"];
    if (typeof content !== "string") return undefined;
    const lines = content.length === 0 ? [] : displayLines(content);
    if (lines.length === 0) return undefined;
    return lines.map((text, index) => ({ kind: "added" as const, lineNo: index + 1, text }));
  }
  if (name === "edit") {
    const oldString = args["old_string"];
    const newString = args["new_string"];
    if (typeof oldString !== "string" || typeof newString !== "string") return undefined;
    const removed = oldString.length === 0 ? [] : displayLines(oldString);
    const added = newString.length === 0 ? [] : displayLines(newString);
    const out: ToolDiffLine[] = [];
    let lineNo = 1;
    for (const text of removed) out.push({ kind: "removed", lineNo: lineNo++, text });
    for (const text of added) out.push({ kind: "added", lineNo: lineNo++, text });
    return out.length > 0 ? out : undefined;
  }
  return undefined;
}

function describeTarget(rawArguments: string, ellipsis: string): string {
  const parsed = parseToolArguments(rawArguments);
  if (parsed.ok) {
    const args = parsed.value;
    const path = args["path"];
    if (typeof path === "string" && path.trim().length > 0) return safeInline(shortenHome(path));
    const command = args["command"];
    if (typeof command === "string" && command.trim().length > 0) {
      return truncate(safeInline(command), 80, ellipsis);
    }
    const pattern = args["pattern"];
    if (typeof pattern === "string" && pattern.trim().length > 0) {
      const include = args["include"];
      const text = typeof include === "string" && include.length > 0 ? `${pattern} · ${include}` : pattern;
      return truncate(safeInline(text), 80, ellipsis);
    }
  }
  const compact = rawArguments.replace(/\s+/g, " ").trim();
  return compact.length > 0 ? truncate(safeInline(compact), 80, ellipsis) : SONAR_ZH_COPY.tool.noTarget;
}

export function createToolState(theme: Theme, call: { readonly name: string; readonly arguments: string }): ToolState {
  const diffLines = buildToolDiffLines(call.name, call.arguments);
  return {
    name: safeInline(call.name),
    target: describeTarget(call.arguments, theme.symbols.ellipsis),
    ...(diffLines !== undefined ? { diffLines } : {}),
    status: signal<ToolStatus>("running"),
    content: signal(""),
  };
}

function toolMeta(state: ToolState): readonly string[] {
  const copy = SONAR_ZH_COPY.tool;
  const status = state.status();
  if (status === "running") return [copy.running];
  if (status === "cancelled") return [copy.interrupted];
  if (status === "error") return [copy.failure];
  const content = state.content();
  if (state.diffLines !== undefined && state.diffLines.length > 0) {
    return [copy.success, copy.linesLabel(state.diffLines.length)];
  }
  const count = toolContentLines(content).length;
  return [copy.success, copy.linesLabel(count)];
}

/** 工具卡正文：运行中为空；完成后折叠显示预览与提示，Ctrl+O 展开显示全文。 */
function createToolBodyNode(theme: Theme, state: ToolState, expanded: () => boolean): UiNode {
  const copy = SONAR_ZH_COPY.tool;
  return new UiNode("canvas", {
    paint: (width: number) => {
      if (width <= 0) return [];
      // Write/Edit：行号 + diff 着色（toolDiffAdded/Removed/Context）；折叠预览 6 行（§0-7）。
      const diffLines = state.diffLines;
      if (diffLines !== undefined && diffLines.length > 0 && state.status() !== "error") {
        const isExpanded = expanded();
        const previewLimit = 6;
        const shown = isExpanded ? diffLines : diffLines.slice(0, previewLimit);
        const rows: string[] = [];
        if (isExpanded) rows.push(truncate(theme.fg("toolTitle", copy.outputLabel), width, ""));
        const visibleDiff = isExpanded || shown.length === diffLines.length;
        for (const line of shown) {
          const color =
            line.kind === "added"
              ? "toolDiffAdded"
              : line.kind === "removed"
                ? "toolDiffRemoved"
                : "toolDiffContext";
          const marker = line.kind === "added" ? "+" : line.kind === "removed" ? "-" : " ";
          const text = `${copy.diffGutter(line.lineNo)} ${marker} ${line.text}`;
          rows.push(truncate(theme.fg(color, text), width, theme.symbols.ellipsis));
        }
        if (!isExpanded && !visibleDiff) {
          rows.push(truncate(theme.style("dim", copy.moreLines(diffLines.length - shown.length)), width, theme.symbols.ellipsis));
        }
        return rows;
      }
      const content = state.content();
      if (content.length === 0) return [];
      const color = state.status() === "error" ? "error" : "toolOutput";
      // 工具输出是不可信 raw output：清洗后再画预览/展开（见 toolContentLines）。
      const lines = toolContentLines(content);
      const rows: string[] = [];
      if (expanded()) {
        rows.push(truncate(theme.fg("toolTitle", copy.outputLabel), width, ""));
        for (const line of lines) {
          const parts = line.length === 0 ? [""] : wrap(line, width);
          for (const part of parts) rows.push(truncate(theme.fg(color, part), width, ""));
        }
        return rows;
      }
      const preview = lines.slice(0, TOOL_PREVIEW_LINES);
      let truncated = lines.length > preview.length;
      for (const line of preview) {
        if (visibleWidth(line) > width) {
          truncated = true;
          rows.push(truncate(theme.fg(color, line), width, theme.symbols.ellipsis));
        } else {
          rows.push(truncate(theme.fg(color, line), width, ""));
        }
      }
      if (truncated) {
        const hidden = lines.length - preview.length;
        const hint = hidden > 0 ? copy.moreLines(hidden) : copy.truncatedHint;
        rows.push(truncate(theme.style("dim", hint), width, theme.symbols.ellipsis));
      }
      return rows;
    },
  });
}

/** 工具卡：复用 fork `tool` 框线/状态字形（执行中 / 成功 / 失败 / 已中断）。 */
export function createToolNode(theme: Theme, state: ToolState, expanded: () => boolean): UiNode {
  const copy = SONAR_ZH_COPY.tool;
  const body = createToolBodyNode(theme, state, expanded);
  return new UiNode("tool", {
    name: state.name,
    title: copy.titles[state.name] ?? state.name,
    target: state.target,
    status: () => state.status(),
    tone: () => {
      const status = state.status();
      if (status === "error") return "error";
      if (status === "done") return "success";
      if (status === "cancelled") return "muted";
      return "pending";
    },
    meta: () => toolMeta(state),
    children: body,
  });
}

// ─── ask 模式工具权限确认卡片（inline，y/N） ──────────────────────────────────

export type ApprovalStatus = "pending" | "allowed" | "denied" | "cancelled";

export interface ApprovalState {
  readonly name: string;
  readonly target: string;
  /** 审批卡里展示的更多参数摘要（最多 4 行，剥控制符）。 */
  readonly detailLines: readonly string[];
  readonly status: Signal<ApprovalStatus>;
}

export function createApprovalState(request: ToolApprovalRequest, ellipsis: string): ApprovalState {
  const detailLines: string[] = [];
  const parsed = parseToolArguments(request.arguments);
  if (parsed.ok) {
    for (const [key, value] of Object.entries(parsed.value).slice(0, 4)) {
      const raw =
        typeof value === "string" ? safeInline(value) : safeInline(JSON.stringify(value) ?? String(value));
      if (raw.length === 0) continue;
      detailLines.push(`${key}: ${truncate(raw, 80, ellipsis)}`);
    }
  } else {
    const raw = safeInline(request.arguments);
    if (raw.length > 0) detailLines.push(truncate(raw, 80, ellipsis));
  }
  return {
    name: safeInline(request.name),
    target: describeTarget(request.arguments, ellipsis),
    detailLines,
    status: signal<ApprovalStatus>("pending"),
  };
}

/**
 * 审批卡片：整行 `customMessageBg` 底色的 inline 提示块，标题含 `[y/N]`；
 * 按 y/n 后状态原地切换为「已允许 / 已拒绝 / 已取消」。
 */
export function createApprovalNode(theme: Theme, state: ApprovalState): UiNode {
  const copy = SONAR_ZH_COPY.approval;
  return new UiNode("canvas", {
    paint: (width: number) => {
      if (width <= 0) return [];
      const bg = (text: string): string => theme.bg("customMessageBg", padTo(text, width));
      const rows: string[] = [
        bg(truncate(theme.style("warning strong", copy.title(state.name)), width, theme.symbols.ellipsis)),
      ];
      if (state.target.length > 0) {
        rows.push(bg(truncate(theme.fg("muted", `  ${state.target}`), width, theme.symbols.ellipsis)));
      }
      for (const detail of state.detailLines) {
        rows.push(bg(truncate(theme.fg("dim", `  ${detail}`), width, theme.symbols.ellipsis)));
      }
      const status = state.status();
      if (status === "pending") {
        rows.push(bg(truncate(theme.style("dim", `  ${copy.hint}`), width, theme.symbols.ellipsis)));
      } else {
        const line =
          status === "allowed"
            ? theme.fg("success", `  ${copy.allowed}`)
            : status === "denied"
              ? theme.fg("warning", `  ${copy.denied}`)
              : theme.style("dim", `  ${copy.cancelled}`);
        rows.push(bg(truncate(line, width, theme.symbols.ellipsis)));
      }
      return rows;
    },
  });
}

// ─── `!命令` 直跑的 exec-run 卡片 ────────────────────────────────────────────

/** exec-run 折叠时显示的尾部输出行数（TUI-REPLICA-SPEC §0-7：exec-run 20 行）。 */
const EXEC_PREVIEW_LINES = 20;

export type ExecRunStatus = "running" | "done" | "error" | "cancelled";

export interface ExecRunState {
  readonly command: string;
  readonly status: Signal<ExecRunStatus>;
  readonly content: Signal<string>;
  readonly exitCode: Signal<number | undefined>;
  readonly timedOut: Signal<boolean>;
}

export function createExecRunState(command: string): ExecRunState {
  return {
    command: safeInline(command),
    status: signal<ExecRunStatus>("running"),
    content: signal(""),
    exitCode: signal<number | undefined>(undefined),
    timedOut: signal(false),
  };
}

/**
 * 用户直跑命令卡（exec-run）：全宽 `bashMode` 顶/底 rule + `$ command` + 输出
 * （折叠显示尾部 20 行；隐藏行提示用圆括号风格 `(Ctrl+O 展开)`，区别于工具卡）。
 * 底 rule 的标签显示运行状态（执行中 / 完成 / 失败（退出码 N）/ 已取消）。
 */
export function createExecRunNode(theme: Theme, state: ExecRunState, expanded: () => boolean): UiNode {
  const copy = SONAR_ZH_COPY.exec;
  return new UiNode("canvas", {
    paint: (width: number) => {
      if (width <= 0) return [];
      const box = theme.symbols.box;
      const horizontal = box.horizontal;
      const ruleColor = "bashMode";
      const rule = (label?: string, labelColor?: string): string => {
        if (label === undefined) {
          return truncate(theme.fg(ruleColor, horizontal.repeat(Math.max(1, width))), width, "");
        }
        const lead = horizontal.repeat(3);
        const text = ` ${label} `;
        const room = width - visibleWidth(lead) - visibleWidth(text);
        if (room < 1) return truncate(theme.fg(ruleColor, horizontal.repeat(Math.max(1, width))), width, "");
        const styled = labelColor !== undefined ? theme.fg(labelColor, text) : theme.fg("dim", text);
        return `${theme.fg(ruleColor, lead)}${styled}${theme.fg(ruleColor, horizontal.repeat(room))}`;
      };

      const inner = Math.max(1, width - 1);
      const rows: string[] = [rule()];
      for (const part of wrap(`$ ${state.command}`, inner)) {
        rows.push(` ${truncate(theme.style("bashMode strong", part), inner, theme.symbols.ellipsis)}`);
      }

      const content = state.content();
      const lines = toolContentLines(content);
      if (lines.length > 0) {
        rows.push("");
        if (expanded()) {
          for (const line of lines) {
            const parts = line.length === 0 ? [""] : wrap(line, inner);
            for (const part of parts) rows.push(` ${truncate(theme.fg("muted", part), inner, "")}`);
          }
        } else {
          const preview = lines.slice(-EXEC_PREVIEW_LINES);
          let lineTruncated = false;
          for (const line of preview) {
            if (visibleWidth(line) > inner) {
              lineTruncated = true;
              rows.push(` ${truncate(theme.fg("muted", line), inner, theme.symbols.ellipsis)}`);
            } else {
              rows.push(` ${truncate(theme.fg("muted", line), inner, "")}`);
            }
          }
          const hidden = lines.length - preview.length;
          if (hidden > 0) {
            rows.push(` ${truncate(theme.style("dim", copy.hiddenHint(hidden)), inner, theme.symbols.ellipsis)}`);
          } else if (lineTruncated) {
            rows.push(` ${truncate(theme.style("dim", copy.truncatedHint), inner, theme.symbols.ellipsis)}`);
          }
        }
      }

      const status = state.status();
      if (status === "running") rows.push(rule(copy.running, "dim"));
      else if (status === "cancelled") rows.push(rule(copy.cancelled, "warning"));
      else if (status === "error") {
        rows.push(rule(copy.failure(state.exitCode(), state.timedOut()), "error"));
      } else rows.push(rule(copy.success, "success"));
      return rows;
    },
  });
}
