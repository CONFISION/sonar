/**
 * 会话树 UI 的纯格式化辅助（ticket 08）：
 * - 会话树可读展示（`/tree`）
 * - 当前分支可读导出（Markdown，`/export`）
 * - 最后一条助手回复查找（`/copy`）
 *
 * 所有中文标题/标签集中在 `copy.zh.ts`；这里只做纯文本拼装，便于测试与复用。
 */
import type { SessionRecord, SessionStore } from "@sonar/core";
import { SONAR_ZH_COPY } from "./copy.zh.ts";
import { singleLine, stripControl } from "./text/sanitize.ts";

const EXPORT_SNIPPET_LIMIT = 36;

/** 单行安全摘要（剥控制符、换行压空格、过长截断）。 */
function summarize(text: string, limit: number): string {
  const safe = singleLine(stripControl(text)).trim();
  if (safe.length === 0) return "";
  const chars = [...safe];
  return chars.length > limit ? `${chars.slice(0, limit).join("")}…` : safe;
}

function nodeSummary(record: SessionRecord): string {
  const copy = SONAR_ZH_COPY.sessionTree;
  const content = summarize(record.content, EXPORT_SNIPPET_LIMIT);
  if (record.role === "injected") {
    const label = record.label !== undefined ? summarize(record.label, EXPORT_SNIPPET_LIMIT) : "";
    if (label.length > 0 && content.length > 0) return `${label} · ${content}`;
    return label.length > 0 ? label : content.length > 0 ? content : copy.emptySummary;
  }
  if (content.length > 0) return content;
  if (record.toolCalls !== undefined && record.toolCalls.length > 0) {
    return `${copy.toolCallSummary}：${record.toolCalls.map((call) => call.name).join(" / ")}`;
  }
  return copy.emptySummary;
}

/**
 * 展示整棵会话树（含所有分支）：每行 `<缩进><连接符><节点 id>  [角色] 摘要`；
 * 当前节点标 `← 当前`，其它叶子标 `（叶子）`；没有记录时返回空数组。
 */
export function formatSessionTreeLines(session: SessionStore): string[] {
  const copy = SONAR_ZH_COPY.sessionTree;
  const records = session.list();
  if (records.length === 0) return [];
  const currentId = session.currentLeafId();
  const lines: string[] = [
    copy.header(currentId ?? copy.none, records.length, session.leaves().length),
  ];

  const render = (record: SessionRecord, prefix: string, connector: string, childPrefix: string): void => {
    const children = session.childrenOf(record.id);
    const roleLabel =
      record.role === "injected" && record.kind === "compaction"
        ? copy.roles["compaction"] ?? copy.roles["injected"] ?? record.role
        : copy.roles[record.role] ?? record.role;
    const summary = nodeSummary(record);
    const suffix =
      record.id === currentId
        ? `  ${copy.currentMarker}`
        : children.length === 0
          ? `  ${copy.leafMarker}`
          : "";
    const keepFromNote =
      record.role === "injected" && record.kind === "compaction" && record.keepFrom !== undefined
        ? `  ${copy.compactionKeepFrom(record.keepFrom)}`
        : "";
    lines.push(`${prefix}${connector}${record.id}  [${roleLabel}] ${summary}${keepFromNote}${suffix}`);
    children.forEach((child, index) => {
      const isLast = index === children.length - 1;
      render(child, childPrefix, isLast ? "└─ " : "├─ ", `${childPrefix}${isLast ? "   " : "│  "}`);
    });
  };

  const roots = session.roots();
  roots.forEach((root, index) => {
    const isLast = index === roots.length - 1;
    render(root, "", isLast ? "└─ " : "├─ ", isLast ? "   " : "│  ");
  });
  return lines;
}

function fenceSafe(content: string): string {
  return content.length === 0 ? SONAR_ZH_COPY.sessionExport.emptyContent : content;
}

/** 选择比正文里最长反引号串更长的围栏，避免工具输出自带 ``` 时导出 Markdown 围栏错位。 */
function codeFence(content: string): string[] {
  if (content.length === 0) return [SONAR_ZH_COPY.sessionExport.emptyContent];
  const longestRun = (content.match(/`+/g) ?? []).reduce((max, run) => Math.max(max, run.length), 0);
  const fence = "`".repeat(Math.max(3, longestRun + 1));
  return [fence, content, fence];
}

/** 当前分支（root → 当前节点）导出为可读 Markdown（含 user / assistant / injected / tool 摘要）。 */
export function buildSessionExportMarkdown(session: SessionStore, exportedAt: Date = new Date()): string {
  const copy = SONAR_ZH_COPY.sessionExport;
  const branch = session.currentBranch();
  const title = session.title();
  const lines: string[] = [];
  lines.push(`# ${copy.markdownTitle}${title !== undefined ? `：${title}` : ""}`);
  lines.push("");
  lines.push(`- ${copy.sessionIdLabel}：${session.id}`);
  lines.push(`- ${copy.sessionTitleLabel}：${title ?? copy.unnamed}`);
  lines.push(`- ${copy.exportedAtLabel}：${exportedAt.toISOString()}`);
  lines.push(`- ${copy.messagesLabel}：${copy.messagesValue(branch.length)}`);
  lines.push(`- ${copy.branchLabel}：${branch.length > 0 ? branch.map((record) => record.id).join(" → ") : copy.emptyContent}`);
  lines.push("");

  for (const record of branch) {
    switch (record.role) {
      case "user":
        lines.push(`## ${copy.userHeading}`, "", fenceSafe(record.content), "");
        break;
      case "assistant": {
        lines.push(`## ${copy.assistantHeading}`, "");
        lines.push(fenceSafe(record.content), "");
        if (record.toolCalls !== undefined && record.toolCalls.length > 0) {
          for (const call of record.toolCalls) {
            lines.push(`- ${copy.toolCallLine(call.name, summarize(call.arguments, 160))}`);
          }
          lines.push("");
        }
        break;
      }
      case "tool": {
        const status = record.aborted === true
          ? copy.toolCancelled
          : record.ok === false
            ? copy.toolError
            : copy.toolOk;
        lines.push(`### ${copy.toolHeading(record.name ?? "tool", status)}`, "", ...codeFence(record.content), "");
        break;
      }
      case "injected": {
        if (record.kind === "compaction") {
          lines.push(`## ${copy.compactionHeading}`, "");
          if (record.keepFrom !== undefined) lines.push(copy.compactionKeepFrom(record.keepFrom), "");
          lines.push(fenceSafe(record.content), "");
        } else {
          const label = record.label ?? record.kind ?? "";
          lines.push(`## ${copy.injectedHeading(label)}`, "", fenceSafe(record.content), "");
        }
        break;
      }
      default:
        break;
    }
  }
  return lines.join("\n");
}

/** 当前分支最后一条有内容的 assistant 回复原文（`/copy` 用）；没有则 undefined。 */
export function findLastAssistantReply(session: SessionStore): string | undefined {
  const branch = session.currentBranch();
  for (let index = branch.length - 1; index >= 0; index -= 1) {
    const record = branch[index]!;
    if (record.role === "assistant" && record.content.trim().length > 0) return record.content;
  }
  return undefined;
}
