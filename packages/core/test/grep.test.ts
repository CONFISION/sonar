import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  createBuiltinTools,
  createGrepTool,
  executeGrepTool,
  GREP_MAX_MATCHES,
  GREP_TOOL_NAME,
} from "@sonar/core";

let workdir: string;

beforeEach(() => {
  workdir = mkdtempSync(join(tmpdir(), "sonar-grep-test-"));
});

afterEach(() => {
  rmSync(workdir, { recursive: true, force: true });
});

function put(relPath: string, content: string | Buffer): string {
  const target = join(workdir, relPath);
  mkdirSync(join(target, ".."), { recursive: true });
  writeFileSync(target, content);
  return target;
}

function seedTree(): void {
  put("src/a.ts", "const foo = 1;\nconst bar = 2;\nfoo again\n");
  put("src/b.go", "package main\nfunc foo() {}\n");
  put("src/binary.bin", Buffer.from("foo\u0000binary", "utf8"));
  put("docs/d.md", "foo in markdown\n");
  put(".git/config", "foo in git\n");
}

describe("grep 工具 schema", () => {
  test("工具名为 grep，必填 pattern，可选 include 与 path", () => {
    const tool = createGrepTool();
    expect(tool.name).toBe(GREP_TOOL_NAME);
    expect(tool.name).toBe("grep");
    expect(tool.parameters["required"]).toEqual(["pattern"]);
    const properties = tool.parameters["properties"] as Record<string, unknown>;
    expect(Object.keys(properties)).toEqual(["pattern", "include", "path"]);
    expect(tool.description).toContain("250");
    expect(createBuiltinTools().map((item) => item.name)).toContain("grep");
  });
});

describe("grep 工具：搜索、include 过滤、跳过二进制与 .git、分组与上限", () => {
  test("按行正则匹配、按文件分组输出、跳过二进制与 .git", () => {
    seedTree();
    const result = executeGrepTool({ pattern: "foo" }, workdir);
    expect(result.ok).toBe(true);
    expect(result.content).toContain("docs/d.md:\n  1: foo in markdown");
    expect(result.content).toContain("src/a.ts:\n  1: const foo = 1;\n  3: foo again");
    expect(result.content).toContain("src/b.go:\n  2: func foo() {}");
    expect(result.content).not.toContain("binary.bin");
    expect(result.content).not.toContain(".git");
    expect(result.content).not.toContain("foo in git");
  });

  test("include 为 *. 扩展名花括号过滤：只搜匹配的文件", () => {
    seedTree();
    const code = executeGrepTool({ pattern: "foo", include: "*.{ts,go}" }, workdir);
    expect(code.ok).toBe(true);
    expect(code.content).toContain("src/a.ts:");
    expect(code.content).toContain("src/b.go:");
    expect(code.content).not.toContain("docs/d.md");
    const md = executeGrepTool({ pattern: "foo", include: "*.md" }, workdir);
    expect(md.content).toBe("docs/d.md:\n  1: foo in markdown");
  });

  test("include 含 / 时按相对路径匹配（如 src/*.go）", () => {
    seedTree();
    const result = executeGrepTool({ pattern: "foo", include: "src/*.go" }, workdir);
    expect(result.ok).toBe(true);
    expect(result.content).toBe("src/b.go:\n  2: func foo() {}");
  });

  test("目录 path 下 include 含 / 仍按相对 cwd 路径匹配（path:src + src/*.ts 命中，与单文件口径一致）", () => {
    seedTree();
    const byPath = executeGrepTool({ pattern: "foo", include: "src/*.ts", path: "src" }, workdir);
    expect(byPath.ok).toBe(true);
    expect(byPath.content).toBe("src/a.ts:\n  1: const foo = 1;\n  3: foo again");
    const byName = executeGrepTool({ pattern: "foo", include: "*.ts", path: "src" }, workdir);
    expect(byName.content).toBe("src/a.ts:\n  1: const foo = 1;\n  3: foo again");
    const filtered = executeGrepTool({ pattern: "foo", include: "src/*.go", path: "src" }, workdir);
    expect(filtered.content).toBe("src/b.go:\n  2: func foo() {}");
  });

  test("path 指定子目录或单个文件", () => {
    seedTree();
    const scoped = executeGrepTool({ pattern: "bar", path: "src" }, workdir);
    expect(scoped.content).toBe("src/a.ts:\n  2: const bar = 2;");
    const single = executeGrepTool({ pattern: "bar", path: "src/a.ts" }, workdir);
    expect(single.content).toBe("src/a.ts:\n  2: const bar = 2;");
  });

  test("单个文件 + include：不含 / 时按文件名匹配（*.ts 命中），含 / 时按相对路径匹配（src/*.ts 命中）", () => {
    seedTree();
    const byName = executeGrepTool({ pattern: "foo", include: "*.ts", path: "src/a.ts" }, workdir);
    expect(byName.ok).toBe(true);
    expect(byName.content).toContain("src/a.ts:\n  1: const foo = 1;\n  3: foo again");
    expect(byName.content).not.toContain("没有找到匹配的内容");

    const byPath = executeGrepTool({ pattern: "foo", include: "src/*.ts", path: "src/a.ts" }, workdir);
    expect(byPath.ok).toBe(true);
    expect(byPath.content).toContain("src/a.ts:\n  1: const foo = 1;\n  3: foo again");

    // 不匹配的 include 仍然过滤掉（单文件也不应绕过 include）。
    const filtered = executeGrepTool({ pattern: "foo", include: "*.md", path: "src/a.ts" }, workdir);
    expect(filtered).toEqual({ ok: true, content: "没有找到匹配的内容：foo" });
  });

  test("正则语义：支持 | 等正则元字符（不是字面量）", () => {
    put("x.txt", "alpha\nbeta\ngamma\n");
    const result = executeGrepTool({ pattern: "^(alpha|gamma)$" }, workdir);
    expect(result.ok).toBe(true);
    expect(result.content).toBe("x.txt:\n  1: alpha\n  3: gamma");
  });

  test("上限 250 条：达到上限后停止并注明截断", () => {
    const lines = Array.from({ length: 300 }, (_, index) => `match foo ${index + 1}`);
    put("many.txt", `${lines.join("\n")}\n`);
    const result = executeGrepTool({ pattern: "foo" }, workdir);
    expect(result.ok).toBe(true);
    const matchLines = result.content.split("\n").filter((line) => /^  \d+: /.test(line));
    expect(matchLines).toHaveLength(GREP_MAX_MATCHES);
    expect(result.content).toContain("[结果已截断：已达到 250 条匹配上限]");
    expect(result.content).not.toContain("match foo 251");
  });

  test("没有匹配 / 非法正则 / 参数非法 / 路径不存在 → 各自的 ok 与中文文案", () => {
    seedTree();
    expect(executeGrepTool({ pattern: "zzz-not-found" }, workdir)).toEqual({
      ok: true,
      content: "没有找到匹配的内容：zzz-not-found",
    });
    const badRegex = executeGrepTool({ pattern: "[" }, workdir);
    expect(badRegex.ok).toBe(false);
    expect(badRegex.content).toContain("不是合法的正则表达式");
    expect(executeGrepTool({ pattern: "" }, workdir).content).toContain("pattern 必须是非空字符串");
    expect(executeGrepTool({ pattern: "foo", include: "" }, workdir).content).toContain(
      "include 必须是非空字符串",
    );
    const missing = executeGrepTool({ pattern: "foo", path: "nope" }, workdir);
    expect(missing.ok).toBe(false);
    expect(missing.content).toContain("路径不存在：nope");
  });
});
