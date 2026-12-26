import { describe, expect, test } from "bun:test";
import { existsSync, readFileSync, statSync } from "node:fs";
import { resolve } from "node:path";

const REPO_ROOT = resolve(import.meta.dir, "..");

function readJson(path: string): Record<string, unknown> {
  return JSON.parse(readFileSync(resolve(REPO_ROOT, path), "utf8")) as Record<string, unknown>;
}

function readText(path: string): string {
  return readFileSync(resolve(REPO_ROOT, path), "utf8");
}

describe("分发：根包可全局安装（bun install -g）", () => {
  test("根 package.json 声明 bin.sonar 指向 cli 入口，且无外部依赖（离线可装）", () => {
    const rootPkg = readJson("package.json");
    expect(rootPkg["bin"]).toEqual({ sonar: "./packages/cli/src/main.ts" });
    expect(rootPkg["dependencies"] ?? {}).toEqual({});
    expect(rootPkg["devDependencies"] ?? {}).toEqual({});
    expect(rootPkg["private"]).toBe(true);

    const scripts = rootPkg["scripts"] as Record<string, string>;
    expect(scripts["build"]).toContain("scripts/build-dist.ts");
    expect(scripts["compile"]).toContain("--compile");
    expect(scripts["smoke:install"]).toContain("scripts/install-smoke.ts");
    expect(scripts["dod:check"]).toContain("scripts/dod-check.sh");

    const mainPath = resolve(REPO_ROOT, "packages/cli/src/main.ts");
    expect(existsSync(mainPath)).toBe(true);
    expect(readFileSync(mainPath, "utf8").startsWith("#!/usr/bin/env bun\n")).toBe(true);
  });

  test("开发依赖下放 workspace 包（cli），不拖累根包的全局安装", () => {
    const cliPkg = readJson("packages/cli/package.json");
    const devDeps = (cliPkg["devDependencies"] ?? {}) as Record<string, string>;
    expect(devDeps["typescript"]).toContain("7.");
    expect(devDeps["@types/bun"]).toBeDefined();
    expect(devDeps["@xterm/headless"]).toBeDefined();

    // 根包无依赖后由 bunfig 固定 hoisted 布局，保证 bun run typecheck / bun test 解析稳定。
    const bunfig = readText("bunfig.toml");
    expect(bunfig).toContain("linker");
    expect(bunfig).toContain("hoisted");
  });

  test("tsconfig paths 让 @sonar/* 在安装后（无 workspace node_modules）也能解析到源码", () => {
    const tsconfig = JSON.parse(readText("tsconfig.json")) as {
      compilerOptions?: { paths?: Record<string, string[]> };
    };
    const paths = tsconfig.compilerOptions?.paths ?? {};
    expect(paths["@sonar/ai"]).toEqual(["./packages/ai/src/index.ts"]);
    expect(paths["@sonar/cli"]).toEqual(["./packages/cli/src/index.ts"]);
    expect(paths["@sonar/core"]).toEqual(["./packages/core/src/index.ts"]);
    expect(paths["@sonar/tui"]).toEqual(["./packages/tui/src/index.ts"]);
  });

  test("分发与验收脚本存在、可执行且带 shebang", () => {
    for (const [path, shebang] of [
      ["scripts/build-dist.ts", "#!/usr/bin/env bun"],
      ["scripts/install-smoke.ts", "#!/usr/bin/env bun"],
      ["scripts/dod-check.sh", "#!/usr/bin/env bash"],
    ] as const) {
      const full = resolve(REPO_ROOT, path);
      expect(existsSync(full)).toBe(true);
      expect(readText(path).startsWith(shebang)).toBe(true);
      expect(statSync(full).mode & 0o111).not.toBe(0);
    }
  });
});

describe("README（中文安装 / 配置 / 命令文档）", () => {
  const readme = readText("README.md");

  test("写清安装方式（本机与 GitHub）、首次初始化与可选构建产物", () => {
    expect(readme).toContain("bun install -g .");
    expect(readme).toContain("git+https://github.com/CONFISION/sonar.git");
    expect(readme).toContain("SYSTEM.md");
    expect(readme).toContain("首次");
    expect(readme).toContain("不覆盖");
    expect(readme).toContain("bun run build");
    expect(readme).toContain("bun run compile");
  });

  test("写清 config.json 字段（providers/models/permissions/mcp.servers 与凭据两种方式）", () => {
    for (const keyword of [
      "config.json",
      "providers",
      "models",
      "protocol",
      "baseUrl",
      "contextWindow",
      "apiKey",
      "apiKeyEnv",
      "permissions",
      "full-access",
      "ask",
      "mcp",
      "servers",
      "stdio",
      "http",
    ]) {
      expect(readme).toContain(keyword);
    }
  });

  test("列出全部 24 条 slash 命令与 -p / --json / --resume / acp 用法", () => {
    const commands = [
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
    for (const name of commands) {
      expect(readme).toContain(`\`/${name}`);
    }
    expect(readme).toContain("sonar -p");
    expect(readme).toContain("--json");
    expect(readme).toContain("--resume");
    expect(readme).toContain("sonar acp");
    expect(readme).toContain("Zed");
    expect(readme).toContain("ACP");
  });

  test("写清提示词层（SYSTEM/AGENTS/persona/skills）、权限两档、MCP 示例、测试与开发", () => {
    for (const keyword of [
      "AGENTS.md",
      "persona",
      "SKILL.md",
      "full-access",
      "ask",
      "mcp.servers",
      "bun test",
      "bun run typecheck",
      "bun run build",
      "docs/testing.md",
    ]) {
      expect(readme).toContain(keyword);
    }
  });

  test("不泄露真实密钥或个人凭据占位以外的敏感信息", () => {
    expect(readme).not.toMatch(/sk-[A-Za-z0-9]{16,}/);
    expect(readme).not.toContain("BEGIN PRIVATE KEY");
    expect(readme).not.toContain("BEGIN RSA PRIVATE KEY");
  });
});

describe("CI 就绪配置与 DoD 验证文档", () => {
  test(".github/workflows/ci.yml：跑 install/typecheck/test，无发布外发步骤", () => {
    const path = resolve(REPO_ROOT, ".github/workflows/ci.yml");
    expect(existsSync(path)).toBe(true);
    const yml = readText(".github/workflows/ci.yml");
    expect(yml).toContain("bun install --frozen-lockfile");
    expect(yml).toContain("bun run typecheck");
    expect(yml).toContain("bun test");
    expect(yml).toContain("workflow_dispatch");
    // 绝不应在 CI 里发布、推分支或调用外网接口。
    expect(yml).not.toContain("git push");
    expect(yml).not.toContain("deploy");
    expect(yml).not.toContain("curl ");
    expect(yml).not.toContain("secrets.");
    // 基础结构检查：name / "on" / jobs / runs-on / steps 齐全。
    expect(yml).toMatch(/^name:\s*\S+/m);
    expect(yml).toMatch(/^"on":$/m);
    expect(yml).toMatch(/^jobs:\s*$/m);
    expect(yml).toMatch(/runs-on:/);
    expect(yml).toMatch(/steps:/);
  });

  test("docs/testing.md 存在并说明自动化测试范围与手动验证边界", () => {
    const path = resolve(REPO_ROOT, "docs/testing.md");
    expect(existsSync(path)).toBe(true);
    const doc = readText("docs/testing.md");
    for (const keyword of ["bun test", "bun run typecheck", "586", "假 provider", "ACP"]) {
      expect(doc).toContain(keyword);
    }
  });
});
