import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { runCli } from "../src/cli.ts";

const CLI_ENTRY = resolve(import.meta.dir, "../src/main.ts");
const REPO_ASSET_PATH = resolve(import.meta.dir, "../../../assets/SYSTEM.default.md");

let tempRoot: string;
let fakeHome: string;
let sonarHome: string;

beforeEach(() => {
  tempRoot = mkdtempSync(join(tmpdir(), "sonar-cli-test-"));
  fakeHome = join(tempRoot, "home");
  sonarHome = join(fakeHome, ".sonar");
  mkdirSync(fakeHome, { recursive: true });
});

afterEach(() => {
  rmSync(tempRoot, { recursive: true, force: true });
});

function envFor(): Record<string, string> {
  return { HOME: fakeHome, USERPROFILE: fakeHome, SONAR_HOME: sonarHome };
}

interface CliResult {
  exitCode: number;
  stdout: string;
  stderr: string;
}

function runSonar(args: string[]): CliResult {
  const result = Bun.spawnSync({
    cmd: [process.execPath, CLI_ENTRY, ...args],
    env: { ...process.env, ...envFor() },
    cwd: fakeHome,
    stdout: "pipe",
    stderr: "pipe",
  });
  return {
    exitCode: result.exitCode ?? -1,
    stdout: result.stdout.toString(),
    stderr: result.stderr.toString(),
  };
}

function validConfig(): Record<string, unknown> {
  return {
    model: "local-chat",
    providers: {
      local: {
        protocol: "openai",
        baseUrl: "http://127.0.0.1:8080/v1",
        apiKeyEnv: "SONAR_TEST_KEY",
      },
    },
    models: {
      "local-chat": { provider: "local", contextWindow: 128000 },
    },
  };
}

function writeConfig(content: unknown): string {
  mkdirSync(sonarHome, { recursive: true });
  const filePath = join(sonarHome, "config.json");
  const text = typeof content === "string" ? content : JSON.stringify(content, null, 2);
  writeFileSync(filePath, text, "utf8");
  return filePath;
}

function systemPath(): string {
  return join(sonarHome, "SYSTEM.md");
}

function expectSystemMatchesTemplate(): void {
  const path = systemPath();
  expect(existsSync(path)).toBe(true);
  expect(readFileSync(path).equals(readFileSync(REPO_ASSET_PATH))).toBe(true);
}

describe("sonar --help / -h", () => {
  test("--help 打印中文帮助，退出码 0，不依赖 config、不创建 SONAR_HOME", () => {
    const result = runSonar(["--help"]);

    expect(result.exitCode).toBe(0);
    expect(result.stderr).toBe("");
    expect(result.stdout).toContain("声呐（sonar）");
    expect(result.stdout).toContain("用法：");
    expect(result.stdout).toContain("--help");
    expect(result.stdout).toContain("acp");
    expect(result.stdout).toContain("config.json");
    expect(result.stdout).toMatch(/[\u4e00-\u9fff]/);
    expect(existsSync(sonarHome)).toBe(false);
  });

  test("-h 等价于 --help", () => {
    const result = runSonar(["-h"]);

    expect(result.exitCode).toBe(0);
    expect(result.stderr).toBe("");
    expect(result.stdout).toContain("用法：");
    expect(result.stdout).toContain("-h, --help");
    expect(existsSync(sonarHome)).toBe(false);
  });

  test("即使配置文件损坏，--help 也不读配置并正常退出", () => {
    writeConfig('{ "providers": ');

    const result = runSonar(["--help"]);

    expect(result.exitCode).toBe(0);
    expect(result.stderr).toBe("");
    expect(result.stdout).toContain("声呐（sonar）");
    expect(existsSync(join(sonarHome, "SYSTEM.md"))).toBe(false);
  });
});

describe("sonar 正常启动（无参数）", () => {
  test("读取配置、首次写入默认 SYSTEM、打印中文就绪摘要", () => {
    const configPath = writeConfig(validConfig());

    const result = runSonar([]);

    expect(result.exitCode).toBe(0);
    expect(result.stderr).toBe("");
    expect(result.stdout).toContain("声呐（sonar）已就绪");
    expect(result.stdout).toContain(configPath);
    expect(result.stdout).toContain("权限模式：full-access");
    expect(result.stdout).toContain("当前模型：local-chat");
    expect(result.stdout).toContain("已写入默认英文 SYSTEM");

    const systemPath = join(sonarHome, "SYSTEM.md");
    expect(existsSync(systemPath)).toBe(true);
    expect(readFileSync(systemPath).equals(readFileSync(REPO_ASSET_PATH))).toBe(true);
  });

  test("已有 SYSTEM.md 时绝不覆盖，并提示已存在", () => {
    writeConfig(validConfig());
    const systemPath = join(sonarHome, "SYSTEM.md");
    const customContent = "用户自己写的 SYSTEM 提示词。\n";
    writeFileSync(systemPath, customContent, "utf8");

    const result = runSonar([]);

    expect(result.exitCode).toBe(0);
    expect(result.stderr).toBe("");
    expect(result.stdout).toContain("已存在，未改动");
    expect(readFileSync(systemPath, "utf8")).toBe(customContent);
  });

  test("最小配置只写 permissions=ask：缺省 providers/models，未指定模型", () => {
    writeConfig({ permissions: "ask" });

    const result = runSonar([]);

    expect(result.exitCode).toBe(0);
    expect(result.stderr).toBe("");
    expect(result.stdout).toContain("权限模式：ask");
    expect(result.stdout).toContain("当前模型：未指定");
    expectSystemMatchesTemplate();
  });
});

describe("sonar 配置错误（中文报错 + 非零退出码）", () => {
  test("缺失配置文件：退出码 1，stderr 含路径，SYSTEM.md 仍按模板首次写入", () => {
    const configPath = join(sonarHome, "config.json");

    const result = runSonar([]);

    expect(result.exitCode).toBe(1);
    expect(result.stdout).toBe("");
    expect(result.stderr).toContain("未找到配置文件");
    expect(result.stderr).toContain(configPath);
    expect(existsSync(configPath)).toBe(false);
    expectSystemMatchesTemplate();
  });

  test("非法 JSON：退出码 1，stderr 含路径与「不是合法的 JSON」，SYSTEM.md 已写入", () => {
    const configPath = writeConfig('{ "providers": ');

    const result = runSonar([]);

    expect(result.exitCode).toBe(1);
    expect(result.stdout).toBe("");
    expect(result.stderr).toContain("不是合法的 JSON");
    expect(result.stderr).toContain(configPath);
    expect(readFileSync(configPath, "utf8")).toBe('{ "providers": ');
    expectSystemMatchesTemplate();
  });

  test("字段错误：退出码 1，stderr 含字段名、期望与实际值，SYSTEM.md 已写入", () => {
    const configPath = writeConfig({
      providers: { local: { protocol: "grpc", baseUrl: "http://127.0.0.1:8080/v1" } },
      models: {},
    });

    const result = runSonar([]);

    expect(result.exitCode).toBe(1);
    expect(result.stdout).toBe("");
    expect(result.stderr).toContain(configPath);
    expect(result.stderr).toContain("providers.local.protocol");
    expect(result.stderr).toContain('"grpc"');
    expect(result.stderr).toContain('"openai"');
    expect(result.stderr).toContain('"anthropic"');
    expectSystemMatchesTemplate();
  });

  test("配置错误时也不覆盖已有的自定义 SYSTEM.md", () => {
    writeConfig('{ "providers": ');
    const customContent = "用户手写的 SYSTEM，配置出错也不许覆盖。\n";
    writeFileSync(systemPath(), customContent, "utf8");

    const result = runSonar([]);

    expect(result.exitCode).toBe(1);
    expect(result.stderr).toContain("不是合法的 JSON");
    expect(readFileSync(systemPath(), "utf8")).toBe(customContent);
  });
});

describe("sonar 未识别参数", () => {
  test("打印中文错误并返回用法退出码 2，不读配置", () => {
    const result = runSonar(["--nope"]);

    expect(result.exitCode).toBe(2);
    expect(result.stdout).toBe("");
    expect(result.stderr).toContain("未识别的参数：--nope");
    expect(result.stderr).toContain("sonar --help");
    expect(existsSync(sonarHome)).toBe(false);
  });
});

describe("交互终端判定（isTTY 参数化，ticket 04 接 TUI 装配）", () => {
  // 进程内调用 runCli（不 spawn），通过 ioOverrides 注入伪终端标志；
  // 真实 PTY 下的 TUI 行为由 tui-pty.test.ts / tui-chat-pty.test.ts 覆盖。
  test("stdin/stdout 都是 TTY 时走 TUI 装配分支：模型未配置以中文报错退出 1（不打印就绪摘要）", async () => {
    writeConfig({ permissions: "ask" });
    const out: string[] = [];
    const err: string[] = [];

    const code = await runCli([], {
      env: envFor(),
      stdout: text => out.push(text),
      stderr: text => err.push(text),
      stdinIsTTY: true,
      stdoutIsTTY: true,
    });

    expect(code).toBe(1);
    expect(out.join("")).not.toContain("声呐（sonar）已就绪");
    expect(err.join("")).toContain("未配置模型");
    expect(existsSync(systemPath())).toBe(true);
  });

  test("任一不是 TTY 就退回非 TTY 就绪摘要（stdin 为 TTY、stdout 为管道）", async () => {
    writeConfig(validConfig());
    const out: string[] = [];
    const err: string[] = [];

    const code = await runCli([], {
      env: envFor(),
      stdout: text => out.push(text),
      stderr: text => err.push(text),
      stdinIsTTY: true,
      stdoutIsTTY: false,
    });

    expect(code).toBe(0);
    expect(err.join("")).toBe("");
    expect(out.join("")).toContain("声呐（sonar）已就绪");
    expect(out.join("")).toContain("当前模型：local-chat");
  });

  test("缺凭据时在 TUI 装配分支以中文报错退出 1（不进入 TUI、不打印就绪摘要）", async () => {
    writeConfig(validConfig());
    const out: string[] = [];
    const err: string[] = [];

    const code = await runCli([], {
      env: { ...envFor(), SONAR_TEST_KEY: "" },
      stdout: text => out.push(text),
      stderr: text => err.push(text),
      stdinIsTTY: true,
      stdoutIsTTY: true,
    });

    expect(code).toBe(1);
    expect(out.join("")).toBe("");
    expect(err.join("")).toContain("缺少凭据");
    expect(err.join("")).toContain("SONAR_TEST_KEY");
  });
});
