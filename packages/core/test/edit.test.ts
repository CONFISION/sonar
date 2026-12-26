import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createBuiltinTools, createEditTool, executeEditTool, EDIT_TOOL_NAME } from "@sonar/core";

let workdir: string;

beforeEach(() => {
  workdir = mkdtempSync(join(tmpdir(), "sonar-edit-test-"));
});

afterEach(() => {
  rmSync(workdir, { recursive: true, force: true });
});

function put(name: string, content: string | Buffer): string {
  const target = join(workdir, name);
  writeFileSync(target, content);
  return target;
}

describe("edit 工具 schema", () => {
  test("工具名为 edit，参数 schema 要求 path / old_string / new_string 且带可选 replace_all", () => {
    const tool = createEditTool();
    expect(tool.name).toBe(EDIT_TOOL_NAME);
    expect(tool.name).toBe("edit");
    expect(tool.description).toContain("唯一匹配");
    expect(tool.parameters["required"]).toEqual(["path", "old_string", "new_string"]);
    const properties = tool.parameters["properties"] as Record<string, unknown>;
    expect(Object.keys(properties)).toEqual(["path", "old_string", "new_string", "replace_all"]);
    expect(createBuiltinTools().map((item) => item.name)).toContain("edit");
  });
});

describe("edit 工具：精确字面量替换", () => {
  test("唯一匹配：替换成功并原子写回，无临时文件残留", () => {
    const target = put("a.txt", "Hello, world!\n");
    const result = executeEditTool({ path: "a.txt", old_string: "world", new_string: "声呐" }, workdir);
    expect(result).toEqual({ ok: true, content: "已编辑文件：a.txt（替换 1 处）" });
    expect(readFileSync(target, "utf8")).toBe("Hello, 声呐!\n");
    expect(readdirSync(workdir)).toEqual(["a.txt"]);
  });

  test("多行字面量匹配 + 空 new_string 删除", () => {
    put("multi.txt", "start\nfoo\nbar\nend\n");
    const replaced = executeEditTool({ path: "multi.txt", old_string: "foo\nbar", new_string: "baz" }, workdir);
    expect(replaced.ok).toBe(true);
    expect(readFileSync(join(workdir, "multi.txt"), "utf8")).toBe("start\nbaz\nend\n");

    const deleted = executeEditTool({ path: "multi.txt", old_string: "start\n", new_string: "" }, workdir);
    expect(deleted.ok).toBe(true);
    expect(readFileSync(join(workdir, "multi.txt"), "utf8")).toBe("baz\nend\n");
  });

  test("字面量而非正则：old_string 里的正则元字符按普通字符匹配", () => {
    put("regex.txt", "a.b+c (d)\n");
    const result = executeEditTool({ path: "regex.txt", old_string: "a.b+c", new_string: "X" }, workdir);
    expect(result.ok).toBe(true);
    expect(readFileSync(join(workdir, "regex.txt"), "utf8")).toBe("X (d)\n");
  });

  test("多处匹配且 replace_all 未指定（默认 false）：报错且不写入任何改动", () => {
    const original = "foo bar foo baz foo";
    const target = put("dup.txt", original);
    const result = executeEditTool({ path: "dup.txt", old_string: "foo", new_string: "qux" }, workdir);
    expect(result.ok).toBe(false);
    expect(result.content).toContain("找到 3 处匹配");
    expect(result.content).toContain("未写入任何改动");
    expect(readFileSync(target, "utf8")).toBe(original);
    expect(readdirSync(workdir)).toEqual(["dup.txt"]);
  });

  test("多处匹配但 replace_all=true：替换所有非重叠匹配", () => {
    const target = put("dup.txt", "foo bar foo baz foo");
    const result = executeEditTool(
      { path: "dup.txt", old_string: "foo", new_string: "qux", replace_all: true },
      workdir,
    );
    expect(result).toEqual({ ok: true, content: "已编辑文件：dup.txt（替换 3 处）" });
    expect(readFileSync(target, "utf8")).toBe("qux bar qux baz qux");
  });

  test("replace_all=true 单处匹配也正常替换", () => {
    const target = put("one.txt", "hello world");
    const result = executeEditTool(
      { path: "one.txt", old_string: "world", new_string: "universe", replace_all: true },
      workdir,
    );
    expect(result.ok).toBe(true);
    expect(readFileSync(target, "utf8")).toBe("hello universe");
  });

  test("0 处匹配：报错且不写入", () => {
    const target = put("missing.txt", "Hello, world!");
    const result = executeEditTool({ path: "missing.txt", old_string: "不存在", new_string: "x" }, workdir);
    expect(result.ok).toBe(false);
    expect(result.content).toContain("找不到要替换的文本");
    expect(result.content).toContain("未写入任何改动");
    expect(readFileSync(target, "utf8")).toBe("Hello, world!");
  });

  test("参数非法：path/old_string 空、new_string 非字符串、replace_all 非布尔一律 ok=false", () => {
    put("x.txt", "abc");
    expect(executeEditTool({ old_string: "a", new_string: "b" }, workdir)).toEqual({
      ok: false,
      content: "参数 path 必须是非空字符串。",
    });
    expect(executeEditTool({ path: "x.txt", old_string: "", new_string: "b" }, workdir).content).toContain(
      "old_string 必须是非空字符串",
    );
    expect(executeEditTool({ path: "x.txt", old_string: "a", new_string: 1 }, workdir).content).toContain(
      "new_string 必须是字符串",
    );
    const badFlag = executeEditTool(
      { path: "x.txt", old_string: "a", new_string: "b", replace_all: "yes" },
      workdir,
    );
    expect(badFlag.ok).toBe(false);
    expect(badFlag.content).toContain("replace_all 必须是布尔值");
    expect(readFileSync(join(workdir, "x.txt"), "utf8")).toBe("abc");
  });

  test("文件不存在 / 是目录 / 是二进制（含 NUL）：各自 ok=false 中文错误", () => {
    const missing = executeEditTool({ path: "nope.txt", old_string: "a", new_string: "b" }, workdir);
    expect(missing).toEqual({ ok: false, content: "文件不存在：nope.txt" });

    mkdirSync(join(workdir, "adir"));
    const dir = executeEditTool({ path: "adir", old_string: "a", new_string: "b" }, workdir);
    expect(dir.ok).toBe(false);
    expect(dir.content).toContain("这是一个目录，不是文件");

    put("bin.dat", Buffer.from([0x61, 0x00, 0x62, 0x0a]));
    const binary = executeEditTool({ path: "bin.dat", old_string: "a", new_string: "b" }, workdir);
    expect(binary.ok).toBe(false);
    expect(binary.content).toContain("二进制文件");
  });
});
