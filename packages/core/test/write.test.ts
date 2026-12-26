import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createBuiltinTools, createWriteTool, executeWriteTool, WRITE_TOOL_NAME } from "@sonar/core";

let workdir: string;

beforeEach(() => {
  workdir = mkdtempSync(join(tmpdir(), "sonar-write-test-"));
});

afterEach(() => {
  rmSync(workdir, { recursive: true, force: true });
});

describe("write 工具 schema", () => {
  test("工具名为 write，参数 schema 要求 path 与 content", () => {
    const tool = createWriteTool();
    expect(tool.name).toBe(WRITE_TOOL_NAME);
    expect(tool.name).toBe("write");
    expect(tool.description.length).toBeGreaterThan(0);
    expect(tool.parameters["type"]).toBe("object");
    expect(tool.parameters["required"]).toEqual(["path", "content"]);
    const properties = tool.parameters["properties"] as Record<string, unknown>;
    expect(Object.keys(properties)).toEqual(["path", "content"]);
    expect(createBuiltinTools().map((item) => item.name)).toContain("write");
  });
});

describe("write 工具：写入与原子性", () => {
  test("创建新文件并自动建缺失的父目录（UTF-8 中文内容逐字节一致）", () => {
    const result = executeWriteTool({ path: "a/b/c/新建.txt", content: "你好\n世界\n" }, workdir);
    expect(result.ok).toBe(true);
    expect(result.content).toContain("新建");
    expect(result.content).toContain("2 行");
    expect(result.content).toContain("新建.txt");
    const target = join(workdir, "a/b/c/新建.txt");
    expect(readFileSync(target, "utf8")).toBe("你好\n世界\n");
    // 原子写结束后目录里不残留临时文件。
    expect(readdirSync(join(workdir, "a/b/c"))).toEqual(["新建.txt"]);
  });

  test("覆盖已有文件（覆盖语义 + 原内容被替换）", () => {
    const target = join(workdir, "note.txt");
    writeFileSync(target, "旧内容\n", "utf8");
    const result = executeWriteTool({ path: "note.txt", content: "新内容" }, workdir);
    expect(result.ok).toBe(true);
    expect(result.content).toContain("覆盖");
    expect(result.content).toContain("1 行");
    expect(readFileSync(target, "utf8")).toBe("新内容");
    expect(readdirSync(workdir)).toEqual(["note.txt"]);
  });

  test("空 content 合法：写入 0 字节文件（0 行）", () => {
    const result = executeWriteTool({ path: "empty.txt", content: "" }, workdir);
    expect(result.ok).toBe(true);
    expect(result.content).toContain("0 行");
    expect(readFileSync(join(workdir, "empty.txt"), "utf8")).toBe("");
  });

  test("绝对路径可写（即使 cwd 不同）", () => {
    const target = join(workdir, "abs.txt");
    const result = executeWriteTool({ path: target, content: "abs" }, join(workdir, "elsewhere"));
    expect(result.ok).toBe(true);
    expect(readFileSync(target, "utf8")).toBe("abs");
  });

  test("父目录链上有普通文件（ENOTDIR）：失败且不留临时文件、不写坏原文件", () => {
    writeFileSync(join(workdir, "blocker"), "原样", "utf8");
    const result = executeWriteTool({ path: "blocker/child.txt", content: "x" }, workdir);
    expect(result.ok).toBe(false);
    expect(result.content).toContain("路径中有一段不是目录");
    expect(readFileSync(join(workdir, "blocker"), "utf8")).toBe("原样");
    expect(readdirSync(workdir)).toEqual(["blocker"]);
  });

  test("参数非法（缺 path / 空 path / content 非字符串）一律 ok=false 中文错误", () => {
    expect(executeWriteTool({ content: "x" }, workdir)).toEqual({
      ok: false,
      content: "参数 path 必须是非空字符串。",
    });
    expect(executeWriteTool({ path: "   ", content: "x" }, workdir).ok).toBe(false);
    const badContent = executeWriteTool({ path: "x.txt", content: 123 }, workdir);
    expect(badContent.ok).toBe(false);
    expect(badContent.content).toContain("content");
  });

  test("目标是目录时报错，不写任何东西", () => {
    mkdirSync(join(workdir, "adir"));
    const result = executeWriteTool({ path: "adir", content: "x" }, workdir);
    expect(result.ok).toBe(false);
    expect(result.content).toContain("这是一个目录，不是文件");
  });
});
