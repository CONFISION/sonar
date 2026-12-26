import { describe, expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { PACKAGE_NAME as AI_PACKAGE } from "@sonar/ai";
import { PACKAGE_NAME as CLI_PACKAGE, HELP_TEXT, loadConfig, runCli } from "@sonar/cli";
import { PACKAGE_NAME as CORE_PACKAGE } from "@sonar/core";
import { PACKAGE_NAME as TUI_PACKAGE } from "@sonar/tui";

const REPO_ROOT = resolve(import.meta.dir, "..");

interface PackageJson {
  name: string;
  private?: boolean;
  workspaces?: string[];
  scripts?: Record<string, string>;
  exports?: Record<string, string>;
  bin?: Record<string, string>;
}

function readJson(path: string): PackageJson {
  return JSON.parse(readFileSync(path, "utf8")) as PackageJson;
}

describe("monorepo 四包可导入", () => {
  test("四个 workspace 包均可按包名 import 并导出内容", () => {
    expect(AI_PACKAGE).toBe("@sonar/ai");
    expect(CORE_PACKAGE).toBe("@sonar/core");
    expect(TUI_PACKAGE).toBe("@sonar/tui");
    expect(CLI_PACKAGE).toBe("@sonar/cli");

    expect(typeof loadConfig).toBe("function");
    expect(typeof runCli).toBe("function");
    expect(HELP_TEXT).toContain("声呐（sonar）");
  });
});

describe("monorepo 工程配置", () => {
  test("根 package.json 声明 workspaces 与 test / typecheck 脚本", () => {
    const rootPkg = readJson(resolve(REPO_ROOT, "package.json"));
    expect(rootPkg.private).toBe(true);
    expect(rootPkg.workspaces).toEqual(["packages/*"]);
    expect(rootPkg.scripts?.["test"]).toBe("bun test");
    expect(rootPkg.scripts?.["typecheck"]).toContain("tsc --noEmit");
  });

  test("四包 package.json 名称与入口齐全", () => {
    const expected: [string, string][] = [
      ["ai", "@sonar/ai"],
      ["core", "@sonar/core"],
      ["tui", "@sonar/tui"],
      ["cli", "@sonar/cli"],
    ];

    for (const [dir, name] of expected) {
      const pkg = readJson(resolve(REPO_ROOT, "packages", dir, "package.json"));
      expect(pkg.name).toBe(name);
      expect(pkg.exports?.["."]).toBe("./src/index.ts");
      expect(existsSync(resolve(REPO_ROOT, "packages", dir, "src", "index.ts"))).toBe(true);
    }
  });

  test("cli 包声明 sonar 二进制，入口带 bun shebang", () => {
    const cliPkg = readJson(resolve(REPO_ROOT, "packages", "cli", "package.json"));
    expect(cliPkg.bin).toEqual({ sonar: "./src/main.ts" });

    const mainPath = resolve(REPO_ROOT, "packages", "cli", "src", "main.ts");
    expect(existsSync(mainPath)).toBe(true);
    expect(readFileSync(mainPath, "utf8").startsWith("#!/usr/bin/env bun\n")).toBe(true);
  });

  test(".gitignore 忽略 node_modules，但不忽略工作区手写的 .sonar/", () => {
    const gitignore = readFileSync(resolve(REPO_ROOT, ".gitignore"), "utf8");
    const entries = gitignore.split(/\r?\n/).map((line) => line.trim());
    expect(entries).toContain("node_modules/");
    expect(entries).not.toContain(".sonar/");
    expect(entries).not.toContain(".sonar");
  });
});
