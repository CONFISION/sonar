import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  createBuiltinTools,
  createReadTool,
  executeReadTool,
  READ_MAX_BYTES,
  READ_MAX_LINES,
  READ_TOOL_NAME,
} from "@sonar/core";

let workdir: string;

beforeEach(() => {
  workdir = mkdtempSync(join(tmpdir(), "sonar-read-test-"));
});

afterEach(() => {
  rmSync(workdir, { recursive: true, force: true });
});

function writeFile(name: string, content: string): string {
  const target = join(workdir, name);
  writeFileSync(target, content, "utf8");
  return target;
}

describe("read 工具 schema", () => {
  test("工具名为 read，参数 schema 要求 path，描述非空", () => {
    const tool = createReadTool();
    expect(tool.name).toBe(READ_TOOL_NAME);
    expect(tool.name).toBe("read");
    expect(tool.description.length).toBeGreaterThan(0);
    expect(tool.parameters["type"]).toBe("object");
    expect(tool.parameters["required"]).toEqual(["path"]);
    const properties = tool.parameters["properties"] as Record<string, unknown>;
    expect(Object.keys(properties)).toEqual(["path", "offset", "limit"]);
    expect(createBuiltinTools().map((item) => item.name)).toEqual(["read", "write", "edit", "bash", "glob", "grep"]);
  });
});

describe("read 工具：正常读取", () => {
  test("相对路径按 cwd 解析，返回原文", () => {
    writeFile("README.md", "# 标题\n第一行\n第二行\n");
    const result = executeReadTool({ path: "README.md" }, workdir);
    expect(result).toEqual({ ok: true, content: "# 标题\n第一行\n第二行" });
  });

  test("绝对路径可读（即使 cwd 不同）", () => {
    const target = writeFile("abs.txt", "absolute");
    const result = executeReadTool({ path: target }, join(workdir, "somewhere-else"));
    expect(result).toEqual({ ok: true, content: "absolute" });
  });

  test("offset / limit 切片（行号从 1 开始）", () => {
    writeFile("lines.txt", "L1\nL2\nL3\nL4\nL5\n");
    expect(executeReadTool({ path: "lines.txt", offset: 2, limit: 2 }, workdir)).toEqual({
      ok: true,
      content: "L2\nL3",
    });
    expect(executeReadTool({ path: "lines.txt", offset: 4 }, workdir)).toEqual({ ok: true, content: "L4\nL5" });
    expect(executeReadTool({ path: "lines.txt", limit: 1 }, workdir)).toEqual({ ok: true, content: "L1" });
  });

  test("CRLF 文件按行切片且输出以 \\n 连接", () => {
    writeFile("crlf.txt", "a\r\nb\r\nc\r\n");
    expect(executeReadTool({ path: "crlf.txt", offset: 2, limit: 1 }, workdir)).toEqual({ ok: true, content: "b" });
  });

  test("空文件返回空内容；无结尾换行的文件不丢最后一行", () => {
    writeFile("empty.txt", "");
    expect(executeReadTool({ path: "empty.txt" }, workdir)).toEqual({ ok: true, content: "" });
    writeFile("tail.txt", "x\ny");
    expect(executeReadTool({ path: "tail.txt" }, workdir)).toEqual({ ok: true, content: "x\ny" });
  });

  test("文件尾部空行保留为一行（text 结束于单个换行时的真实空行）", () => {
    writeFile("blank.txt", "a\n\n");
    expect(executeReadTool({ path: "blank.txt" }, workdir)).toEqual({ ok: true, content: "a\n" });
  });
});

describe("read 工具：截断上限（2000 行 / 50 KiB 先到为准）", () => {
  test("超过 2000 行：保留前 2000 行并在结果里注明截断", () => {
    const lines = Array.from({ length: 2500 }, (_, index) => `line-${index + 1}`);
    writeFile("many.txt", `${lines.join("\n")}\n`);

    const result = executeReadTool({ path: "many.txt" }, workdir);
    expect(result.ok).toBe(true);
    const [body, note] = result.content.split("\n\n[");
    const bodyLines = (body ?? "").split("\n");
    expect(bodyLines).toHaveLength(READ_MAX_LINES);
    expect(bodyLines[0]).toBe("line-1");
    expect(bodyLines[READ_MAX_LINES - 1]).toBe(`line-${READ_MAX_LINES}`);
    expect(note).toContain("输出已截断");
    expect(note).toContain("行数超过 2000 行");
    expect(note).toContain("第 1–2000 行");
    expect(note).toContain("文件共 2500 行");
  });

  test("显式 limit 大于 2000 仍受 2000 行上限约束并注明截断", () => {
    writeFile("many2.txt", `${Array.from({ length: 2200 }, (_, i) => `L${i}`).join("\n")}\n`);
    const result = executeReadTool({ path: "many2.txt", limit: 5000 }, workdir);
    expect(result.ok).toBe(true);
    expect(result.content).toContain("[输出已截断：行数超过 2000 行");
  });

  test("超过 50 KiB：保留能放下的行并注明字节截断", () => {
    // 每行 1000 字节（含换行 1001），60 行 ≈ 60 KiB > 50 KiB。
    const line = "a".repeat(1000);
    writeFile("big.txt", `${Array.from({ length: 60 }, () => line).join("\n")}\n`);

    const result = executeReadTool({ path: "big.txt" }, workdir);
    expect(result.ok).toBe(true);
    const [body, note] = result.content.split("\n\n[");
    const bodyBytes = Buffer.byteLength(body ?? "", "utf8");
    expect(bodyBytes).toBeLessThanOrEqual(READ_MAX_BYTES);
    expect(bodyBytes).toBeGreaterThan(READ_MAX_BYTES - 1001);
    // 51 行 × 1000 字节 + 50 个换行 = 51050 ≤ 51200；再加一行会超。
    expect((body ?? "").split("\n")).toHaveLength(51);
    expect(note).toContain("输出已截断");
    expect(note).toContain("50 KiB");
    expect(note).not.toContain("行数超过 2000 行");
  });

  test("单行本身超过 50 KiB：按字节截断该行，不抛错", () => {
    const hugeLine = "中".repeat(30000); // 3 字节/字 ≈ 90 KB
    writeFile("huge.txt", hugeLine);

    const result = executeReadTool({ path: "huge.txt" }, workdir);
    expect(result.ok).toBe(true);
    const [body, note] = result.content.split("\n\n[");
    expect(Buffer.byteLength(body ?? "", "utf8")).toBeLessThanOrEqual(READ_MAX_BYTES);
    // 截断不切坏多字节字符：长度是 3 的倍数（"中" 为 3 字节）。
    expect(Buffer.byteLength(body ?? "", "utf8") % 3).toBe(0);
    expect(note).toContain("50 KiB");
  });
});

describe("read 工具：错误情况返回 ok=false 而不是崩", () => {
  test("文件不存在", () => {
    const result = executeReadTool({ path: "missing.txt" }, workdir);
    expect(result.ok).toBe(false);
    expect(result.content).toContain("文件不存在");
    expect(result.content).toContain("missing.txt");
  });

  test("目标是目录", () => {
    mkdirSync(join(workdir, "subdir"));
    const result = executeReadTool({ path: "subdir" }, workdir);
    expect(result.ok).toBe(false);
    expect(result.content).toContain("目录");
  });

  test("path 缺失/非字符串/空字符串", () => {
    expect(executeReadTool({}, workdir)).toMatchObject({ ok: false });
    expect(executeReadTool({ path: "" }, workdir).content).toContain("path");
    expect(executeReadTool({ path: 42 }, workdir).content).toContain("path");
  });

  test("offset / limit 非法（0、负数、非整数、字符串）", () => {
    writeFile("x.txt", "a\nb\n");
    for (const offset of [0, -1, 1.5, "2"]) {
      const result = executeReadTool({ path: "x.txt", offset }, workdir);
      expect(result.ok).toBe(false);
      expect(result.content).toContain("offset");
    }
    for (const limit of [0, -3, 2.2, "1"]) {
      const result = executeReadTool({ path: "x.txt", limit }, workdir);
      expect(result.ok).toBe(false);
      expect(result.content).toContain("limit");
    }
  });

  test("offset 超出文件总行数", () => {
    writeFile("x.txt", "a\nb\n");
    const result = executeReadTool({ path: "x.txt", offset: 10 }, workdir);
    expect(result.ok).toBe(false);
    expect(result.content).toContain("超出文件总行数");
  });

  test("空文件：默认 offset 成功返回空内容，显式 offset>1 视为越界（与非空文件语义一致）", () => {
    writeFile("empty2.txt", "");
    expect(executeReadTool({ path: "empty2.txt" }, workdir)).toEqual({ ok: true, content: "" });
    expect(executeReadTool({ path: "empty2.txt", offset: 1 }, workdir)).toEqual({ ok: true, content: "" });
    const beyond = executeReadTool({ path: "empty2.txt", offset: 2 }, workdir);
    expect(beyond.ok).toBe(false);
    expect(beyond.content).toContain("超出文件总行数（0）");
  });

  test("二进制文件（含 NUL 字节）拒绝读取", () => {
    writeFileSync(join(workdir, "bin.dat"), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0x01, 0x02]));
    const result = executeReadTool({ path: "bin.dat" }, workdir);
    expect(result.ok).toBe(false);
    expect(result.content).toContain("二进制");
  });
});
