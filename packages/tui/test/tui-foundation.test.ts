import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { SONAR_ZH_COPY } from "../src/copy.zh.ts";
import { resolveSymbolPreset } from "../src/app.ts";
import { diffWords, highlightCode, supportsLanguage, visibleWidth } from "../src/compat/natives.ts";
import { truncate } from "../src/text/width.ts";
import { loadThemeSync } from "../src/theme/loader.ts";
import { PACKAGE_NAME } from "../src/index.ts";

const TUI_SRC = resolve(import.meta.dir, "..", "src");

describe("声呐 TUI 底座：fork 来源与主题", () => {
  test("主题数据保留 omp 原 defaults.json 的 titanium tokens", () => {
    const defaults = JSON.parse(readFileSync(resolve(TUI_SRC, "theme/data/defaults.json"), "utf8")) as Record<
      string,
      { vars?: Record<string, string>; colors?: Record<string, string>; terminal?: Record<string, unknown> }
    >;
    const titanium = defaults["titanium"];
    expect(titanium).toBeDefined();
    expect(titanium?.vars?.["electricBlue"]).toBe("#00b4ff");
    expect(titanium?.vars?.["brushedTitanium"]).toBe("#151820");
    expect(titanium?.vars?.["darkTitanium"]).toBe("#0f1216");
    expect(titanium?.colors?.["accent"]).toBe("electricBlue");
    expect(titanium?.colors?.["border"]).toBe("subtleGray");
    expect(titanium?.colors?.["syntaxPunctuation"]).toBe("dimAluminum");

    const theme = loadThemeSync("titanium", { symbolPreset: "unicode" });
    expect(theme.name).toBe("titanium");
    expect(theme.dark).toBe(true);
    expect(theme.hex("accent")).toBe("#00b4ff");
    expect(theme.hex("border")).toBe("#2a3038");
    expect(theme.hex("borderAccent")).toBe("#00b4ff");
    expect(theme.hex("muted")).toBe("#9ca3b0");
    expect(theme.hex("success")).toBe("#00ff88");
    expect(theme.hex("error")).toBe("#ff5963");
    expect(theme.hex("warning")).toBe("#ffb347");
    expect(theme.hex("statusLineBg")).toBe("#0f1216");
    expect(theme.hex("statusLineModel")).toBe("#00b4ff");
    expect(theme.hex("statusLinePath")).toBe("#e8ecf4");
    expect(theme.hex("statusLineContext")).toBe("#9ca3b0");
  });

  test("符号集默认 nerd，可用 SONAR_SYMBOLS 切 unicode/ascii", () => {
    expect(resolveSymbolPreset({})).toBe("nerd");
    expect(resolveSymbolPreset({ SONAR_SYMBOLS: "unicode" })).toBe("unicode");
    expect(resolveSymbolPreset({ SONAR_SYMBOLS: "ASCII" })).toBe("ascii");
    expect(resolveSymbolPreset({ SONAR_SYMBOLS: "bogus" })).toBe("nerd");
  });

  test("中文文案集中在 SONAR_ZH_COPY，品牌 glyph 是 ◈", () => {
    expect(SONAR_ZH_COPY.brand.glyph).toBe("◈");
    expect(SONAR_ZH_COPY.brand.name).toBe("声呐");
    expect(SONAR_ZH_COPY.windowTitle).toBe("声呐");
    expect(SONAR_ZH_COPY.composer.placeholder).toContain("输入消息");
    expect(SONAR_ZH_COPY.status.modelLabel).toBe("模型");
    expect(SONAR_ZH_COPY.status.modelUnset).toBe("未配置");
    expect(SONAR_ZH_COPY.status.sessionName).toBe("新会话");
    expect(SONAR_ZH_COPY.transcript.userPrefix).toContain("你");
    // 包入口仍导出原包名常量（既有工程测试也断言它）。
    expect(PACKAGE_NAME).toBe("@sonar/tui");
  });
});

describe("原生扩充模块纯 JS 替代（宽度/高亮/词差异）", () => {
  test("宽度测量与截断支持中文/ANSI", () => {
    expect(visibleWidth("声呐", 3)).toBe(4);
    expect(visibleWidth("abc", 3)).toBe(3);
    expect(visibleWidth("\x1b[31m声呐\x1b[39m", 3)).toBe(4);
    expect(visibleWidth("ab\t", 4)).toBe(6);
    expect(truncate("声呐界面", 6, "…")).toBe("声呐…");
    expect(truncate("abcdef", 4, "…")).toBe("abc…");
  });

  test("语法高亮：已支持语言返回 sentinel 色，不支持语言原样返回", () => {
    expect(supportsLanguage("ts")).toBe(true);
    expect(supportsLanguage("python")).toBe(true);
    expect(supportsLanguage("unknown-lang")).toBe(false);
    const colors = {
      comment: "\x1b[38;5;1m",
      keyword: "\x1b[38;5;2m",
      function: "\x1b[38;5;3m",
      variable: "\x1b[38;5;4m",
      string: "\x1b[38;5;5m",
      number: "\x1b[38;5;6m",
      type: "\x1b[38;5;7m",
      operator: "\x1b[38;5;8m",
      punctuation: "\x1b[38;5;9m",
      inserted: "\x1b[38;5;10m",
      deleted: "\x1b[38;5;11m",
    };
    const highlighted = highlightCode('const x = "hi"; // c', "typescript", colors);
    expect(highlighted).toContain("\x1b[38;5;2mconst");
    expect(highlighted).toContain("\x1b[38;5;5m\"hi\"");
    expect(highlighted).toContain("\x1b[38;5;1m// c");
    expect(highlightCode("plain", "unknown-lang", colors)).toBe("plain");
  });

  test("词级 diff 标出新增/删除并保留原文", () => {
    const changes = diffWords("hello brave world", "hello big world");
    expect(changes.filter(c => !c.removed).map(c => c.value).join("")).toBe("hello big world");
    expect(changes.filter(c => !c.added).map(c => c.value).join("")).toBe("hello brave world");
    expect(changes.some(c => c.removed && c.value.includes("brave"))).toBe(true);
    expect(changes.some(c => c.added && c.value.includes("big"))).toBe(true);
    expect(changes.some(c => !c.added && !c.removed && c.value.includes("hello"))).toBe(true);
  });
});
