/**
 * Slash 命令注册表与命令面板（ticket 10）。
 *
 * - 24 条命令单点注册：名字、图标、中文描述、是否已实现（ticket 12 起 mcp 已实现，全部 ready）；
 * - `filterSlashCommands` 按命令名 / 描述实时过滤（带参数时只按第一段过滤，保留参数一起执行）；
 * - `parseSlashInput` 解析 `/name args`；
 * - `createSlashPaletteNode` 画出 TUI-REPLICA-SPEC §0-9 的摘录面板行：
 *   `❯ ` + icon + label 列（clamp(12, 最长label+2, 32)）+ desc（宽 > 40 才画）+ 底部键提示。
 */
import { SONAR_ZH_COPY } from "./copy.zh.ts";
import { UiNode } from "./node.ts";
import type { Theme } from "./theme/contract.ts";
import { padTo, truncate, visibleWidth } from "./text/width.ts";

export type SlashCommandStatus = "ready" | "planned";

export interface SlashCommandDef {
  /** 不含前导 `/` 的命令名。 */
  readonly name: string;
  /** `SymbolSet.icon()` 能解析的图标名 / 符号键。 */
  readonly icon: string;
  readonly description: string;
  readonly status: SlashCommandStatus;
}

/** 24 条 slash 命令（顺序固定：帮助 / 高频操作在前）。 */
export const SLASH_COMMANDS: readonly SlashCommandDef[] = [
  { name: "help", icon: "cmd.question", description: SONAR_ZH_COPY.slash.commands.help, status: "ready" },
  { name: "hotkeys", icon: "cmd.keyboard", description: SONAR_ZH_COPY.slash.commands.hotkeys, status: "ready" },
  { name: "model", icon: "icon.model", description: SONAR_ZH_COPY.slash.commands.model, status: "ready" },
  { name: "effort", icon: "cmd.compass", description: SONAR_ZH_COPY.slash.commands.effort, status: "ready" },
  { name: "tools", icon: "icon.extensionTool", description: SONAR_ZH_COPY.slash.commands.tools, status: "ready" },
  { name: "context", icon: "icon.context", description: SONAR_ZH_COPY.slash.commands.context, status: "ready" },
  { name: "usage", icon: "cmd.stats", description: SONAR_ZH_COPY.slash.commands.usage, status: "ready" },
  { name: "compact", icon: "cmd.compress", description: SONAR_ZH_COPY.slash.commands.compact, status: "ready" },
  { name: "new", icon: "cmd.plus", description: SONAR_ZH_COPY.slash.commands.new, status: "ready" },
  { name: "resume", icon: "cmd.history", description: SONAR_ZH_COPY.slash.commands.resume, status: "ready" },
  { name: "session", icon: "icon.session", description: SONAR_ZH_COPY.slash.commands.session, status: "ready" },
  { name: "fork", icon: "icon.branch", description: SONAR_ZH_COPY.slash.commands.fork, status: "ready" },
  { name: "tree", icon: "icon.worktree", description: SONAR_ZH_COPY.slash.commands.tree, status: "ready" },
  { name: "rename", icon: "cmd.pencil", description: SONAR_ZH_COPY.slash.commands.rename, status: "ready" },
  { name: "export", icon: "cmd.export", description: SONAR_ZH_COPY.slash.commands.export, status: "ready" },
  { name: "copy", icon: "cmd.copy", description: SONAR_ZH_COPY.slash.commands.copy, status: "ready" },
  { name: "skills", icon: "icon.extensionSkill", description: SONAR_ZH_COPY.slash.commands.skills, status: "ready" },
  { name: "mcp", icon: "icon.extensionMcp", description: SONAR_ZH_COPY.slash.commands.mcp, status: "ready" },
  { name: "settings", icon: "cmd.settings", description: SONAR_ZH_COPY.slash.commands.settings, status: "ready" },
  { name: "system", icon: "cmd.gear", description: SONAR_ZH_COPY.slash.commands.system, status: "ready" },
  { name: "persona", icon: "cmd.eye", description: SONAR_ZH_COPY.slash.commands.persona, status: "ready" },
  { name: "permissions", icon: "cmd.shield", description: SONAR_ZH_COPY.slash.commands.permissions, status: "ready" },
  { name: "retry", icon: "cmd.restart", description: SONAR_ZH_COPY.slash.commands.retry, status: "ready" },
  { name: "quit", icon: "cmd.power", description: SONAR_ZH_COPY.slash.commands.quit, status: "ready" },
];

/** 面板固定可见行数（其余靠 ↑↓ 滚动窗口）。 */
export const SLASH_PALETTE_VISIBLE_ROWS = 8;

/** 命令名里最长的一个（决定 label 列宽）。 */
const LONGEST_COMMAND_NAME = SLASH_COMMANDS.reduce((max, def) => Math.max(max, [...def.name].length), 0);

export interface ParsedSlashInput {
  /** 小写命令名（不含 `/`）。 */
  readonly name: string;
  /** 原样命令名（保留大小写，用于提示）。 */
  readonly rawName: string;
  /** 命令名之后的参数原文（已去掉前后空白）。 */
  readonly args: string;
}

/** 解析 `/name args`；不以 `/` 开头或只有裸 `/` 时返回 undefined。 */
export function parseSlashInput(raw: string): ParsedSlashInput | undefined {
  const trimmed = raw.trim();
  if (!trimmed.startsWith("/")) return undefined;
  const rest = trimmed.slice(1).trimStart();
  if (rest.length === 0) return undefined;
  const match = /^(\S+)([\s\S]*)$/.exec(rest);
  if (match === null) return undefined;
  const rawName = match[1]!;
  const args = match[2]!.trim();
  return { name: rawName.toLowerCase(), rawName, args };
}

/**
 * 按命令名 / 描述实时过滤：
 * - 空查询返回全部 24 条；
 * - 查询第一段（命令名位置）可匹配命令名（子串，不分大小写），带参数时仍保留该命令；
 * - 第一段不匹配任何命令名时，回退用整段查询匹配描述（中文搜索如「设置」）。
 */
export function filterSlashCommands(query: string, commands: readonly SlashCommandDef[] = SLASH_COMMANDS): SlashCommandDef[] {
  const trimmed = query.trim().replace(/^\//, "");
  if (trimmed.length === 0) return [...commands];
  const lower = trimmed.toLowerCase();
  const firstToken = lower.split(/\s+/)[0] ?? "";
  if (firstToken.length > 0) {
    const byName = commands.filter((def) => def.name.toLowerCase().includes(firstToken));
    if (byName.length > 0) return byName;
  }
  return commands.filter((def) => def.description.toLowerCase().includes(lower));
}

function clamp(value: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, value));
}

/** 可见窗口 `[start, end)`：让 selected 保持在窗口内（初始居中，边缘滚动）。 */
export function paletteWindow(total: number, selected: number, visible: number): { start: number; end: number } {
  if (total <= visible) return { start: 0, end: total };
  const at = clamp(selected, 0, total - 1);
  const start = clamp(at - Math.floor(visible / 2), 0, total - visible);
  return { start, end: start + visible };
}

/** 面板读取的响应式视图状态（由 app 提供信号访问器）。 */
export interface SlashPaletteView {
  readonly open: () => boolean;
  /** 输入框当前文本（含前导 `/`）。 */
  readonly query: () => string;
  readonly selectedIndex: () => number;
}

/**
 * Slash 命令面板节点（dock 里状态行上方；关闭时不占行）。
 * 行样式按 TUI-REPLICA-SPEC §0-9：`❯ ` + icon + label 列 + desc（宽 > 40）+ selectedBg；
 * 底部键提示（含当前序号/总数，滚动时可见）；未实现命令带「后续版本」标签。
 */
export function createSlashPaletteNode(theme: Theme, view: SlashPaletteView): UiNode {
  const copy = SONAR_ZH_COPY.slash.palette;
  return new UiNode("canvas", {
    paint: (width: number) => {
      if (!view.open() || width <= 0) return [];
      const items = filterSlashCommands(view.query());
      const selected = items.length > 0 ? clamp(view.selectedIndex(), 0, items.length - 1) : -1;
      const { start, end } = paletteWindow(items.length, Math.max(0, selected), SLASH_PALETTE_VISIBLE_ROWS);
      const labelWidth = clamp(12, LONGEST_COMMAND_NAME + 2, 32);
      const showDesc = width > 40;
      const rows: string[] = [];
      for (let index = start; index < end; index += 1) {
        const def = items[index]!;
        const isSelected = index === selected;
        const pointer = isSelected ? `${theme.style("accent strong", "❯")} ` : "  ";
        const glyph = theme.symbols.icon(def.icon) || theme.symbols.symbol("md.bullet") || "•";
        const iconSlot = `${padTo(glyph, 2)} `;
        const label = padTo(def.name, labelWidth);
        const labelStyled = isSelected
          ? theme.style("accent strong", label)
          : def.status === "planned"
            ? theme.fg("dim", label)
            : label;
        let line = `${pointer}${theme.fg(isSelected ? "accent" : "muted", iconSlot)}${labelStyled}`;
        if (showDesc) {
          const used = visibleWidth(pointer) + visibleWidth(iconSlot) + labelWidth;
          const descRoom = Math.max(0, width - used - 1);
          const desc = def.status === "planned" ? `${def.description} · ${copy.plannedTag}` : def.description;
          if (descRoom > 0) {
            const descStyled = theme.fg(isSelected ? "text" : "muted", truncate(desc, descRoom, theme.symbols.ellipsis));
            line += ` ${descStyled}`;
          }
        }
        if (isSelected) {
          rows.push(theme.bg("selectedBg", padTo(truncate(line, width, ""), width)));
        } else {
          rows.push(truncate(line, width, ""));
        }
      }
      if (items.length === 0) {
        rows.push(truncate(theme.fg("warning", copy.empty), width, theme.symbols.ellipsis));
      }
      const position = selected >= 0 ? selected + 1 : 0;
      rows.push(truncate(theme.fg("dim", copy.hint(position, items.length)), width, theme.symbols.ellipsis));
      return rows;
    },
  });
}
