import { describe, expect, test } from "bun:test";
import { paintStatus } from "../src/app.ts";
import { loadThemeSync } from "../src/theme/loader.ts";
import { visibleWidth } from "../src/text/width.ts";

const theme = loadThemeSync("titanium", { symbolPreset: "unicode" });
const ANSI = /\x1b\[[0-9;]*m/g;

function plain(rows: readonly string[]): string {
  return rows.map((row) => row.replace(ANSI, "")).join("\n");
}

describe("状态行（§0-1 / §3.3 完整字段）", () => {
  const context = { text: "上下文 13k/128k (10%)", warn: false };
  const extras = {
    effort: "high" as const,
    git: { branch: "main", dirty: true, root: "/repo" },
    costTokens: 1500,
  };

  test("宽屏按 brand ⟩ model ⟩ effort ⟩ path(含 ↳ activeRepoRoot) ⟩ git ⟩ cost ⟩ gauge ⟩ session_name 完整不截断", () => {
    const rows = paintStatus(theme, 200, "/repo/packages/app", "local-chat", "验收会话", context, extras);
    expect(rows).toHaveLength(1);
    expect(visibleWidth(rows[0]!)).toBe(200);
    const text = plain(rows);
    expect(text).not.toContain("…");
    expect(text).toContain("/repo/packages/app ↳ /repo");
    // 按字段顺序出现：brand ⟩ model ⟩ effort ⟩ path(含 activeRepoRoot) ⟩ git ⟩ cost ⟩ gauge ⟩ session。
    const positions = [
      "◈ 声呐",
      "模型 local-chat",
      "思考 high",
      "/repo/packages/app ↳ /repo",
      "*main",
      "用量 1.5k",
      "上下文 13k/128k (10%)",
      "验收会话",
    ].map((needle) => text.indexOf(needle));
    for (const position of positions) expect(position).toBeGreaterThanOrEqual(0);
    for (let index = 1; index < positions.length; index += 1) {
      expect(positions[index]!).toBeGreaterThan(positions[index - 1]!);
    }
  });

  test("未配置 cost 时不显示用量段；窄屏（40 列）优先保上下文用量完整且不截断", () => {
    const wideNoCost = plain(paintStatus(theme, 160, "/repo", "local-chat", "会话", context, { effort: "off" }));
    expect(wideNoCost).not.toContain("用量");
    expect(wideNoCost).toContain("思考 off");

    const narrow = paintStatus(theme, 40, "/repo/packages/app", "local-chat", "验收会话", context, extras);
    expect(narrow).toHaveLength(1);
    expect(visibleWidth(narrow[0]!)).toBe(40);
    const narrowText = plain(narrow);
    expect(narrowText).toContain("上下文 13k/128k (10%)");
    expect(narrowText).not.toContain("…");
  });

  test("上下文超阈值时用 warning 色（warn 标记透传）", () => {
    const warnRows = paintStatus(theme, 160, "/repo", "local-chat", "会话", { text: "上下文 120k/128k (94%)", warn: true }, {
      effort: "off",
    });
    const text = plain(warnRows);
    expect(text).toContain("上下文 120k/128k (94%)");
    // warning 色 #ffb347 作用在上下文段（truecolor SGR 38;2;255;179;71）。
    expect(warnRows[0]).toContain("38;2;255;179;71");
  });
});
