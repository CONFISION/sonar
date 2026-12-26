import { describe, expect, test } from "bun:test";
import { SONAR_ZH_COPY } from "../src/copy.zh.ts";
import {
  createSlashPaletteNode,
  filterSlashCommands,
  paletteWindow,
  parseSlashInput,
  SLASH_COMMANDS,
  SLASH_PALETTE_VISIBLE_ROWS,
} from "../src/slash.ts";
import { loadThemeSync } from "../src/theme/loader.ts";
import type { UiNode } from "../src/node.ts";
import { visibleWidth } from "../src/text/width.ts";

const EXPECTED_NAMES = [
  "help",
  "hotkeys",
  "model",
  "effort",
  "tools",
  "context",
  "usage",
  "compact",
  "new",
  "resume",
  "session",
  "fork",
  "tree",
  "rename",
  "export",
  "copy",
  "skills",
  "mcp",
  "settings",
  "system",
  "persona",
  "permissions",
  "retry",
  "quit",
];

function paint(node: UiNode, width: number): readonly string[] {
  return (node.props() as { paint: (width: number) => readonly string[] }).paint(width);
}

describe("slash 命令注册表（24 条）", () => {
  test("恰好 24 条、名字/顺序完整、每个都有中文描述与可解析图标", () => {
    expect(SLASH_COMMANDS).toHaveLength(24);
    expect(SLASH_COMMANDS.map((def) => def.name)).toEqual(EXPECTED_NAMES);
    const theme = loadThemeSync("titanium", { symbolPreset: "unicode" });
    for (const def of SLASH_COMMANDS) {
      expect(def.description.length).toBeGreaterThan(0);
      expect(theme.symbols.icon(def.icon)).not.toBe("");
    }
  });

  test("全部 24 条均已实现（ticket 11 起 skills 已实现、ticket 12 起 mcp 已实现）", () => {
    for (const def of SLASH_COMMANDS) {
      expect(def.status).toBe("ready");
    }
  });

  test("空查询返回全部 24 条；按命令名（不分大小写 / 子串）与描述过滤", () => {
    expect(filterSlashCommands("")).toHaveLength(24);
    expect(filterSlashCommands("/")).toHaveLength(24);
    expect(filterSlashCommands("mod").map((def) => def.name)).toEqual(["model"]);
    expect(filterSlashCommands("/MODEL").map((def) => def.name)).toEqual(["model"]);
    expect(filterSlashCommands("help").map((def) => def.name)).toEqual(["help"]);
    // 带参数时仍只按命令名第一段过滤，参数不参与过滤（执行时保留）。
    expect(filterSlashCommands("model alt-chat").map((def) => def.name)).toEqual(["model"]);
    // 第一段不匹配命令名时，按描述全文（中文可搜）。
    expect(filterSlashCommands("快捷键").map((def) => def.name)).toEqual(["hotkeys"]);
    expect(filterSlashCommands("思考强度").map((def) => def.name)).toEqual(["effort"]);
    expect(filterSlashCommands("zzz-no-such-command")).toEqual([]);
  });

  test("parseSlashInput：解析命令名与参数；裸斜杠 / 普通文本不是命令", () => {
    expect(parseSlashInput("/model")).toEqual({ name: "model", rawName: "model", args: "" });
    expect(parseSlashInput("  /Model  alt-chat  ")).toEqual({ name: "model", rawName: "Model", args: "alt-chat" });
    expect(parseSlashInput("/rename 新 标 题")).toEqual({ name: "rename", rawName: "rename", args: "新 标 题" });
    expect(parseSlashInput("/")).toBeUndefined();
    expect(parseSlashInput("普通消息")).toBeUndefined();
  });

  test("paletteWindow：始终把选中项包在窗口内，边缘滚动", () => {
    expect(paletteWindow(24, 0, 8)).toEqual({ start: 0, end: 8 });
    expect(paletteWindow(24, 15, 8)).toEqual({ start: 11, end: 19 });
    expect(paletteWindow(24, 23, 8)).toEqual({ start: 16, end: 24 });
    expect(paletteWindow(3, 2, 8)).toEqual({ start: 0, end: 3 });
  });
});

describe("slash 面板绘制（§0-9 行样式）", () => {
  const theme = loadThemeSync("titanium", { symbolPreset: "unicode" });

  test("关闭时不占行；打开时 8 行 + 底部键提示，含 label 与 desc，行宽不超终端", () => {
    const node = createSlashPaletteNode(theme, {
      open: () => true,
      query: () => "/",
      selectedIndex: () => 0,
    });
    const rows = paint(node, 120);
    expect(rows).toHaveLength(SLASH_PALETTE_VISIBLE_ROWS + 1);
    for (const row of rows) expect(visibleWidth(row)).toBeLessThanOrEqual(120);
    // 第一行选中 help：label + desc 都在。
    expect(rows[0]).toContain("help");
    expect(rows[0]).toContain(SONAR_ZH_COPY.slash.commands.help);
    // 8 条窗口外的命令不在屏上；底部提示含位置 1/24。
    expect(rows.join("\n")).not.toContain("quit");
    expect(rows.at(-1)).toContain("1/24");
    expect(rows.at(-1)).toContain("Esc 关闭");

    const closed = createSlashPaletteNode(theme, { open: () => false, query: () => "/", selectedIndex: () => 0 });
    expect(paint(closed, 120)).toEqual([]);
  });

  test("宽 <= 40 不画 desc；mcp 已实现（不显示「后续版本」标签）", () => {
    const narrow = createSlashPaletteNode(theme, {
      open: () => true,
      query: () => "mcp",
      selectedIndex: () => 0,
    });
    const narrowRows = paint(narrow, 40);
    expect(narrowRows[0]).toContain("mcp");
    expect(narrowRows[0]).not.toContain(SONAR_ZH_COPY.slash.commands.mcp);
    for (const row of narrowRows) expect(visibleWidth(row)).toBeLessThanOrEqual(40);

    const wideRows = paint(narrow, 120);
    expect(wideRows[0]).toContain(SONAR_ZH_COPY.slash.commands.mcp);
    expect(wideRows[0]).not.toContain(SONAR_ZH_COPY.slash.palette.plannedTag);
  });

  test("滚到末尾（selected=23）时窗口显示 quit 与 24/24，无匹配命令显示中文占位", () => {
    const end = createSlashPaletteNode(theme, {
      open: () => true,
      query: () => "/",
      selectedIndex: () => 23,
    });
    const rows = paint(end, 120);
    expect(rows.some((row) => row.includes("quit"))).toBe(true);
    expect(rows.join("\n")).not.toContain("help");
    expect(rows.at(-1)).toContain("24/24");

    const empty = createSlashPaletteNode(theme, {
      open: () => true,
      query: () => "/zzz",
      selectedIndex: () => 0,
    });
    const emptyRows = paint(empty, 120);
    expect(emptyRows[0]).toContain(SONAR_ZH_COPY.slash.palette.empty);
  });
});
