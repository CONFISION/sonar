import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  createBuiltinTools,
  createGlobTool,
  executeGlobTool,
  GLOB_MAX_RESULTS,
  GLOB_TOOL_NAME,
  globToRegExp,
} from "@sonar/core";

let workdir: string;

beforeEach(() => {
  workdir = mkdtempSync(join(tmpdir(), "sonar-glob-test-"));
});

afterEach(() => {
  rmSync(workdir, { recursive: true, force: true });
});

function put(relPath: string, content: string, mtimeSeconds: number): string {
  const target = join(workdir, relPath);
  mkdirSync(join(target, ".."), { recursive: true });
  writeFileSync(target, content, "utf8");
  const time = new Date(mtimeSeconds * 1000);
  utimesSync(target, time, time);
  return target;
}

describe("glob 工具 schema 与模式编译", () => {
  test("工具名为 glob，必填 pattern，可选 path", () => {
    const tool = createGlobTool();
    expect(tool.name).toBe(GLOB_TOOL_NAME);
    expect(tool.name).toBe("glob");
    expect(tool.parameters["required"]).toEqual(["pattern"]);
    const properties = tool.parameters["properties"] as Record<string, unknown>;
    expect(Object.keys(properties)).toEqual(["pattern", "path"]);
    expect(tool.description).toContain("100");
    expect(createBuiltinTools().map((item) => item.name)).toContain("glob");
  });

  test("globToRegExp：* 不跨目录、** 跨目录（含零层）、? 单字符、{a,b} 选择", () => {
    expect(globToRegExp("*.ts").test("a.ts")).toBe(true);
    expect(globToRegExp("*.ts").test("sub/a.ts")).toBe(false);
    expect(globToRegExp("**/*.ts").test("a.ts")).toBe(true);
    expect(globToRegExp("**/*.ts").test("a/b/c.ts")).toBe(true);
    expect(globToRegExp("src/**").test("src/a/b.ts")).toBe(true);
    expect(globToRegExp("?.ts").test("a.ts")).toBe(true);
    expect(globToRegExp("?.ts").test("ab.ts")).toBe(false);
    expect(globToRegExp("*.{ts,go}").test("x.go")).toBe(true);
    expect(globToRegExp("*.{ts,go}").test("x.md")).toBe(false);
  });

  test("globToRegExp：花括号支持嵌套（{a,{b,c}}），未闭合的 { 按字面量处理", () => {
    const nested = globToRegExp("*.{txt,{md,json}}");
    expect(nested.test("x.txt")).toBe(true);
    expect(nested.test("x.md")).toBe(true);
    expect(nested.test("x.json")).toBe(true);
    expect(nested.test("x.yaml")).toBe(false);
    expect(globToRegExp("{a.ts").test("{a.ts")).toBe(true);
  });
});

describe("glob 工具：匹配、隐藏文件、跳过 .git、排序与上限", () => {
  test("** 递归匹配、包含隐藏文件、跳过 .git、按修改时间倒序", () => {
    put("a.ts", "a", 100);
    put(".hidden.ts", "h", 50);
    put("sub/c.ts", "c", 300);
    put("sub/deep/d.ts", "d", 200);
    put(".config/e.ts", "e", 400);
    put(".git/ignored.ts", "git", 500);
    put("sub/.git/also-ignored.ts", "git2", 600);
    put("b.md", "md", 700);

    const result = executeGlobTool({ pattern: "**/*.ts" }, workdir);
    expect(result.ok).toBe(true);
    expect(result.content.split("\n")).toEqual([
      ".config/e.ts",
      "sub/c.ts",
      "sub/deep/d.ts",
      "a.ts",
      ".hidden.ts",
    ]);
    expect(result.content).not.toContain(".git");
    expect(result.content).not.toContain("ignored");
    expect(result.content).not.toContain("b.md");
  });

  test("*.ts 只匹配根目录；不递归（`**` 才递归）", () => {
    put("a.ts", "a", 200);
    put("z.ts", "z", 100);
    put(".hidden.ts", "h", 50);
    put("sub/c.ts", "c", 300);
    const result = executeGlobTool({ pattern: "*.ts" }, workdir);
    expect(result.ok).toBe(true);
    expect(result.content.split("\n")).toEqual(["a.ts", "z.ts", ".hidden.ts"]);
  });

  test("path 指定起始目录：相对起始目录匹配，输出相对 cwd 的路径", () => {
    put("sub/c.ts", "c", 100);
    put("sub/deep/d.ts", "d", 200);
    put("other/e.ts", "e", 300);
    const result = executeGlobTool({ pattern: "**/*.ts", path: "sub" }, workdir);
    expect(result.ok).toBe(true);
    expect(result.content.split("\n")).toEqual(["sub/deep/d.ts", "sub/c.ts"]);
  });

  test("花括号选择 {a,b} 与 ? 单字符", () => {
    put("matching/x.ts", "1", 10);
    put("matching/x.md", "2", 20);
    put("matching/x.json", "3", 30);
    put("matching/ab.ts", "4", 40);
    const braces = executeGlobTool({ pattern: "*.{ts,md}", path: "matching" }, workdir);
    expect(braces.ok).toBe(true);
    expect(braces.content.split("\n")).toEqual(["matching/ab.ts", "matching/x.md", "matching/x.ts"]);
    const single = executeGlobTool({ pattern: "?.ts", path: "matching" }, workdir);
    expect(single.content.split("\n")).toEqual(["matching/x.ts"]);
  });

  test("嵌套花括号 {txt,{md,json}} 在真实目录里正确展开", () => {
    put("nested/a.txt", "1", 30);
    put("nested/b.md", "2", 20);
    put("nested/c.json", "3", 10);
    const result = executeGlobTool({ pattern: "*.{txt,{md,json}}", path: "nested" }, workdir);
    expect(result.ok).toBe(true);
    expect(result.content.split("\n")).toEqual(["nested/a.txt", "nested/b.md", "nested/c.json"]);
  });

  test("超过 100 条：只返回按修改时间倒序的前 100 条并在末尾注明截断", () => {
    mkdirSync(join(workdir, "many"), { recursive: true });
    for (let index = 0; index < 105; index += 1) {
      const name = `f${String(index).padStart(3, "0")}.txt`;
      put(`many/${name}`, String(index), 1000 + index);
    }
    const result = executeGlobTool({ pattern: "*.txt", path: "many" }, workdir);
    expect(result.ok).toBe(true);
    const lines = result.content.split("\n");
    const paths = lines.filter((line) => line.startsWith("many/"));
    expect(paths).toHaveLength(GLOB_MAX_RESULTS);
    expect(paths[0]).toBe("many/f104.txt");
    expect(paths[99]).toBe("many/f005.txt");
    expect(result.content).toContain("共 105 个匹配");
    expect(result.content).toContain("仅显示按修改时间倒序的前 100 条");
  });

  test("没有匹配 / 参数非法 / 目录不存在 → 各自的 ok 与中文文案", () => {
    put("a.md", "md", 10);
    expect(executeGlobTool({ pattern: "*.ts" }, workdir)).toEqual({
      ok: true,
      content: "没有找到匹配的文件：*.ts",
    });
    expect(executeGlobTool({}, workdir)).toEqual({
      ok: false,
      content: "参数 pattern 必须是非空字符串。",
    });
    const missing = executeGlobTool({ pattern: "*.ts", path: "nope" }, workdir);
    expect(missing.ok).toBe(false);
    expect(missing.content).toContain("起始目录不存在：nope");
    const fileAsPath = executeGlobTool({ pattern: "*.md", path: "a.md" }, workdir);
    expect(fileAsPath.ok).toBe(false);
    expect(fileAsPath.content).toContain("这不是一个目录");
  });
});
