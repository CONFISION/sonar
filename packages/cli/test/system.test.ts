import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import {
  defaultSystemTemplatePath,
  ensureDefaultSystem,
  readDefaultSystemTemplate,
} from "@sonar/cli";

const REPO_ASSET_PATH = resolve(import.meta.dir, "../../../assets/SYSTEM.default.md");

let tempRoot: string;

beforeEach(() => {
  tempRoot = mkdtempSync(join(tmpdir(), "sonar-system-test-"));
});

afterEach(() => {
  rmSync(tempRoot, { recursive: true, force: true });
});

describe("默认 SYSTEM 模板", () => {
  test("模板路径指向仓库根 assets/SYSTEM.default.md", () => {
    expect(defaultSystemTemplatePath()).toBe(REPO_ASSET_PATH);
    expect(existsSync(REPO_ASSET_PATH)).toBe(true);
    expect(readDefaultSystemTemplate()).toBe(readFileSync(REPO_ASSET_PATH, "utf8"));
  });
});

describe("ensureDefaultSystem 首次运行初始化", () => {
  test("SYSTEM.md 不存在：自动建目录并写入模板原文（字节一致）", () => {
    const home = join(tempRoot, "nested", "sonar-home");
    expect(existsSync(home)).toBe(false);

    const result = ensureDefaultSystem(home);

    const expectedPath = join(home, "SYSTEM.md");
    expect(result).toEqual({ path: expectedPath, created: true });
    expect(existsSync(expectedPath)).toBe(true);

    const written = readFileSync(expectedPath);
    const expected = readFileSync(REPO_ASSET_PATH);
    expect(written.equals(expected)).toBe(true);

    const text = written.toString("utf8");
    expect(text.startsWith("You are a coding agent running in the terminal.")).toBe(true);
    expect(text.length).toBe(expected.length);
  });

  test("SYSTEM.md 已存在：绝不覆盖，返回 created=false", () => {
    const home = join(tempRoot, "existing-home");
    mkdirSync(home, { recursive: true });
    const systemPath = join(home, "SYSTEM.md");
    const customContent = "# 我自己的 SYSTEM\n\n用户手写的内容，禁止覆盖。\n";
    writeFileSync(systemPath, customContent, "utf8");

    const result = ensureDefaultSystem(home);

    expect(result).toEqual({ path: systemPath, created: false });
    expect(readFileSync(systemPath, "utf8")).toBe(customContent);
  });

  test("幂等：第二次调用不会重写已写入的文件", () => {
    const home = join(tempRoot, "idempotent-home");

    const first = ensureDefaultSystem(home);
    expect(first.created).toBe(true);

    const firstContent = readFileSync(first.path, "utf8");
    const second = ensureDefaultSystem(home);
    expect(second).toEqual({ path: first.path, created: false });
    expect(readFileSync(second.path, "utf8")).toBe(firstContent);
  });
});
