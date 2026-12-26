#!/usr/bin/env bun
/**
 * 安装冒烟：真实执行 `bun install -g <来源>`，验证安装后的 `sonar` 可运行。
 *
 * 用法：
 *   bun scripts/install-smoke.ts                 # 从当前仓库本机路径安装（默认）
 *   bun scripts/install-smoke.ts --source <路径或 git URL>
 *
 * 全程用临时 BUN_INSTALL / HOME / SONAR_HOME，不污染真实全局环境，也不联网：
 * 假 provider 由本进程内的 127.0.0.1 Bun.serve 提供（OpenAI 兼容 SSE）。
 * 验证项：
 *   1. `bun install -g` 成功并生成 sonar 可执行（BUN_INSTALL/bin/sonar）；
 *   2. `sonar --help` 输出中文帮助；
 *   3. 首次启动在全新 SONAR_HOME 写入默认 SYSTEM.md（与 assets/SYSTEM.default.md 字节一致）；
 *   4. `sonar -p "…"` 文本流式打通假 provider 并输出最终答复；
 *   5. `sonar -p "…" --json` stdout 只有合法 JSON 事件行，含 text / usage / done；
 *   6. 假 provider 收到的请求确实是流式 + 带模型/用户消息，settings 与预期一致。
 */
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const ROOT = resolve(import.meta.dir, "..");
const ASSET = join(ROOT, "assets", "SYSTEM.default.md");

function parseSource(argv: string[]): string {
  const idx = argv.indexOf("--source");
  if (idx >= 0) {
    const value = argv[idx + 1];
    if (value === undefined || value.trim().length === 0) {
      process.stderr.write("--source 需要一个非空的本地路径或 git URL。\n");
      process.exit(2);
    }
    return value;
  }
  return ROOT;
}

function fail(message: string): never {
  process.stderr.write(`\n安装冒烟失败：${message}\n`);
  process.exit(1);
}

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) fail(message);
}

interface RunResult {
  exitCode: number;
  stdout: string;
  stderr: string;
}

/** 异步启动子进程并收集输出（不能用 spawnSync：会阻塞进程内假 provider 的事件循环）。 */
async function run(command: string[], options: { cwd: string; env: Record<string, string | undefined> }): Promise<RunResult> {
  const proc = Bun.spawn(command, {
    cwd: options.cwd,
    env: options.env,
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
  });
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  return { exitCode, stdout, stderr };
}

const source = parseSource(process.argv.slice(2));
const tempRoot = mkdtempSync(join(tmpdir(), "sonar-install-smoke-"));
const installDir = join(tempRoot, "install");
const homeDir = join(tempRoot, "home");
const workDir = join(tempRoot, "work");
const sonarHome = join(tempRoot, "sonar-home");
mkdirSync(installDir, { recursive: true });
mkdirSync(homeDir, { recursive: true });
mkdirSync(workDir, { recursive: true });

const bunDir = resolve(process.execPath, "..");
const installEnv: Record<string, string | undefined> = {
  ...process.env,
  BUN_INSTALL: installDir,
  HOME: homeDir,
  PATH: `${bunDir}:${process.env.PATH ?? ""}`,
};

interface Recorded {
  url: string;
  headers: Record<string, string>;
  body: Record<string, unknown>;
}
const requests: Recorded[] = [];
const FAKE_TEXT = "你好，声呐";
const fakeServer = Bun.serve({
  port: 0,
  hostname: "127.0.0.1",
  async fetch(req) {
    const raw = await req.text();
    let body: Record<string, unknown> = {};
    try {
      body = JSON.parse(raw) as Record<string, unknown>;
    } catch {
      body = {};
    }
    requests.push({ url: req.url, headers: Object.fromEntries(req.headers.entries()), body });
    const encoder = new TextEncoder();
    const pieces = ["你好，", "声呐"];
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        for (const piece of pieces) {
          controller.enqueue(
            encoder.encode(
              `data: ${JSON.stringify({
                choices: [{ index: 0, delta: { content: piece }, finish_reason: null }],
              })}\n\n`,
            ),
          );
        }
        controller.enqueue(
          encoder.encode(
            `data: ${JSON.stringify({
              choices: [],
              usage: { prompt_tokens: 12, completion_tokens: 3, total_tokens: 15 },
            })}\n\n`,
          ),
        );
        controller.enqueue(
          encoder.encode(`data: ${JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: "stop" }] })}\n\n`),
        );
        controller.enqueue(encoder.encode("data: [DONE]\n\n"));
        controller.close();
      },
    });
    return new Response(stream, { status: 200, headers: { "content-type": "text/event-stream" } });
  },
});
const port = fakeServer.port;
if (port === undefined) fail("假 provider 未能绑定端口");

try {
  // 1) 真实全局安装（临时 BUN_INSTALL）。
  const install = await run([process.execPath, "install", "-g", source], { cwd: ROOT, env: installEnv });
  assert(
    install.exitCode === 0,
    `bun install -g ${source} 失败（退出码 ${install.exitCode}）：\n${install.stdout}\n${install.stderr}`,
  );
  const binDir = join(installDir, "bin");
  const binName = existsSync(join(binDir, "sonar")) ? "sonar" : existsSync(join(binDir, "sonar.exe")) ? "sonar.exe" : undefined;
  assert(binName !== undefined, `安装后未找到 ${binDir}/sonar 可执行文件。`);
  const sonar = join(binDir, binName);
  process.stdout.write(`  ✓ bun install -g ${source}：已生成 ${sonar}\n`);

  const runtimeEnv: Record<string, string | undefined> = {
    ...installEnv,
    PATH: `${binDir}:${bunDir}:${process.env.PATH ?? ""}`,
    SONAR_HOME: sonarHome,
  };

  // 2) --help。
  const help = await run([sonar, "--help"], { cwd: workDir, env: runtimeEnv });
  const helpText = help.stdout;
  assert(
    help.exitCode === 0 && helpText.includes("声呐（sonar）") && helpText.includes("acp"),
    `sonar --help 异常（退出码 ${help.exitCode}）：${helpText.slice(0, 200)}`,
  );
  assert(!existsSync(join(sonarHome, "SYSTEM.md")), "--help 不应写任何文件或创建 SONAR_HOME");
  process.stdout.write("  ✓ sonar --help：输出中文帮助与 acp 说明，未创建任何配置\n");

  // 3) 写配置（指向本机假 provider），首次真实启动会在全新 SONAR_HOME 写入默认 SYSTEM.md。
  mkdirSync(sonarHome, { recursive: true });
  const config = {
    model: "smoke-model",
    providers: {
      local: {
        protocol: "openai",
        baseUrl: `http://127.0.0.1:${port}/v1`,
        apiKey: "smoke-key",
      },
    },
    models: { "smoke-model": { provider: "local", contextWindow: 128000 } },
    permissions: "full-access",
  };
  const configPath = join(sonarHome, "config.json");
  writeFileSync(configPath, `${JSON.stringify(config, null, 2)}\n`, "utf8");
  // 含明文 apiKey 的 config.json 必须是 0600（见 ticket 15）；创建时显式收紧。
  chmodSync(configPath, 0o600);

  // 4) sonar -p 文本流（会触发首次启动写入 SYSTEM.md）。
  const textRun = await run([sonar, "-p", "请回复一声你好"], { cwd: workDir, env: runtimeEnv });
  const textOut = textRun.stdout;
  assert(
    textRun.exitCode === 0 && textOut.includes(FAKE_TEXT),
    `sonar -p 文本模式失败（退出码 ${textRun.exitCode}）；stdout=${JSON.stringify(textOut)} stderr=${JSON.stringify(
      textRun.stderr,
    )}`,
  );
  const systemPath = join(sonarHome, "SYSTEM.md");
  assert(existsSync(systemPath), "首次启动未在 SONAR_HOME 写入 SYSTEM.md");
  assert(
    readFileSync(systemPath).equals(readFileSync(ASSET)),
    "首次写入的 SYSTEM.md 与 assets/SYSTEM.default.md 不是字节一致",
  );
  process.stdout.write(`  ✓ sonar -p：假 provider 流式返回最终答复「${FAKE_TEXT}」，默认 SYSTEM.md 已写入\n`);

  // 5) sonar -p --json：stdout 必须是逐行合法 JSON 事件（text / usage / done）。
  const firstRequestCount = requests.length;
  const jsonRun = await run([sonar, "-p", "再回复一次", "--json"], { cwd: workDir, env: runtimeEnv });
  const jsonOut = jsonRun.stdout.trim();
  assert(jsonRun.exitCode === 0, `sonar -p --json 失败（退出码 ${jsonRun.exitCode}）：${jsonRun.stderr}`);
  const lines = jsonOut.length === 0 ? [] : jsonOut.split("\n");
  const events: Array<Record<string, unknown>> = [];
  for (const line of lines) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      fail(`--json 的 stdout 混入了非 JSON 行：${JSON.stringify(line)}`);
    }
    assert(typeof parsed === "object" && parsed !== null, "--json 事件必须是 JSON 对象");
    events.push(parsed as Record<string, unknown>);
  }
  const textEvents = events.filter((event) => event["type"] === "text");
  const joined = textEvents.map((event) => String(event["delta"] ?? "")).join("");
  assert(joined === FAKE_TEXT, `--json 文本增量拼接应为「${FAKE_TEXT}」，实际为 ${JSON.stringify(joined)}`);
  assert(
    events.some((event) => event["type"] === "usage"),
    "--json 事件流缺少 usage 事件",
  );
  assert(
    events.some((event) => event["type"] === "done"),
    "--json 事件流缺少 done 事件",
  );
  process.stdout.write(`  ✓ sonar -p --json：${lines.length} 行全为合法 JSON 事件（text / usage / done）\n`);

  // 6) 校验假 provider 实际收到的请求。
  assert(requests.length > firstRequestCount, "假 provider 未收到 --json 回合的请求");
  const last = requests[requests.length - 1]!;
  assert(last.url.endsWith("/v1/chat/completions"), `请求端点异常：${last.url}`);
  assert(last.headers["authorization"] === "Bearer smoke-key", "请求缺少 Authorization: Bearer <apiKey>");
  assert(last.body["stream"] === true, "请求体未设置 stream: true");
  assert(last.body["model"] === "smoke-model", `请求 model 应为 smoke-model，实际 ${JSON.stringify(last.body["model"])}`);
  const messages = last.body["messages"];
  assert(Array.isArray(messages), "请求体缺少 messages 数组");
  assert(
    messages.some((message) => message["role"] === "user" && JSON.stringify(message["content"] ?? "").includes("再回复一次")),
    "请求 messages 未包含本次用户提示词",
  );
  process.stdout.write("  ✓ 假 provider 收到流式请求：Bearer 凭据、model、用户提示词均正确\n");
  process.stdout.write("\n安装冒烟通过（bun install -g → sonar --help / -p / --json 全链路）。\n");
} finally {
  fakeServer.stop(true);
  rmSync(tempRoot, { recursive: true, force: true });
}
