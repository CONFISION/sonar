import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { projectSlug, type SessionRecord } from "@sonar/core";
import { isHelpRequest, parseCliArgs, PRINT_MODE_ASK_DENIED_CONTENT, readDefaultSystemTemplate } from "@sonar/cli";

const CLI_ENTRY = resolve(import.meta.dir, "../src/main.ts");
const TEST_API_KEY = "test-key-123";
/** 首次运行写入的默认 SYSTEM.md 原文（ticket 07 起作为唯一 system 消息发出）。 */
const DEFAULT_SYSTEM = readDefaultSystemTemplate();

let tempRoot: string;
let fakeHome: string;
let sonarHome: string;
const servers: FakeServer[] = [];

beforeEach(() => {
  tempRoot = mkdtempSync(join(tmpdir(), "sonar-headless-test-"));
  fakeHome = join(tempRoot, "home");
  mkdirSync(fakeHome, { recursive: true });
  sonarHome = join(fakeHome, ".sonar");
});

afterEach(() => {
  while (servers.length > 0) servers.pop()?.close();
  rmSync(tempRoot, { recursive: true, force: true });
});

// ---------------------------------------------------------------------------
// 本地假 OpenAI 兼容 SSE 服务（全程 127.0.0.1，绝不联网）
// ---------------------------------------------------------------------------

interface RecordedRequest {
  method: string;
  url: string;
  headers: Record<string, string>;
  body: {
    model?: string;
    stream?: boolean;
    messages?: Array<Record<string, unknown>>;
    tools?: Array<{ type: string; function: { name: string; description: string; parameters: unknown } }>;
    [key: string]: unknown;
  };
}

interface FakeServer {
  baseUrl: string;
  port: number;
  requests: RecordedRequest[];
  close: () => void;
}

function startServer(handler: (request: RecordedRequest, index: number) => Response): FakeServer {
  const requests: RecordedRequest[] = [];
  const server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    async fetch(req) {
      const raw = await req.text();
      let body: RecordedRequest["body"] = {};
      try {
        body = JSON.parse(raw) as RecordedRequest["body"];
      } catch {
        body = {};
      }
      const recorded: RecordedRequest = {
        method: req.method,
        url: req.url,
        headers: Object.fromEntries(req.headers.entries()),
        body,
      };
      const index = requests.length;
      requests.push(recorded);
      return handler(recorded, index);
    },
  });
  const port = server.port;
  if (port === undefined) throw new Error("假服务未能绑定端口");
  const fake: FakeServer = {
    baseUrl: `http://127.0.0.1:${port}/v1`,
    port,
    requests,
    close: () => {
      server.stop(true);
    },
  };
  servers.push(fake);
  return fake;
}

function sseResponse(chunks: string[]): Response {
  const encoder = new TextEncoder();
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const chunk of chunks) controller.enqueue(encoder.encode(chunk));
      controller.close();
    },
  });
  return new Response(stream, { status: 200, headers: { "content-type": "text/event-stream" } });
}

function chunk(payload: unknown): string {
  return `data: ${JSON.stringify(payload)}\n\n`;
}

/** Anthropic Messages 的 SSE 事件行（同时带 event: 与 data.type）。 */
function anthropicEvent(payload: Record<string, unknown>): string {
  const name = typeof payload["type"] === "string" ? payload["type"] : "message";
  return `event: ${name}\ndata: ${JSON.stringify(payload)}\n\n`;
}

/** 文本流响应：若干文本增量 + 可选 usage + finish_reason=stop + [DONE]。 */
function textResponse(parts: string[], usage?: Record<string, number>): Response {
  const lines = parts.map((part) => chunk({ choices: [{ index: 0, delta: { content: part }, finish_reason: null }] }));
  if (usage !== undefined) lines.push(chunk({ choices: [], usage }));
  lines.push(chunk({ choices: [{ index: 0, delta: {}, finish_reason: "stop" }] }));
  lines.push("data: [DONE]\n\n");
  return sseResponse(lines);
}

/**
 * 工具调用流响应：id/name 与参数分片，finish_reason=tool_calls。
 * 故意在每个参数分片里重复携带 function.name，模拟常见兼容端点行为。
 */
function toolCallResponse(call: { id: string; name: string; argsChunks: string[] }): Response {
  const lines = [
    chunk({
      choices: [
        {
          index: 0,
          delta: {
            tool_calls: [{ index: 0, id: call.id, type: "function", function: { name: call.name, arguments: "" } }],
          },
        },
      ],
    }),
    ...call.argsChunks.map((fragment) =>
      chunk({
        choices: [
          { index: 0, delta: { tool_calls: [{ index: 0, function: { name: call.name, arguments: fragment } }] } },
        ],
      }),
    ),
    chunk({ choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }] }),
    "data: [DONE]\n\n",
  ];
  return sseResponse(lines);
}

function thinkingResponse(thinking: string[], answer: string[], usage?: Record<string, number>): Response {
  const lines = [
    ...thinking.map((part) => chunk({ choices: [{ index: 0, delta: { reasoning_content: part } }] })),
    ...answer.map((part) => chunk({ choices: [{ index: 0, delta: { content: part } }] })),
  ];
  if (usage !== undefined) lines.push(chunk({ choices: [], usage }));
  lines.push(chunk({ choices: [{ index: 0, delta: {}, finish_reason: "stop" }] }), "data: [DONE]\n\n");
  return sseResponse(lines);
}

// ---------------------------------------------------------------------------
// 子进程与配置辅助
// ---------------------------------------------------------------------------

interface CliResult {
  exitCode: number;
  stdout: string;
  stderr: string;
}

function baseEnv(extra: Record<string, string> = {}): Record<string, string> {
  return {
    PATH: process.env["PATH"] ?? "",
    HOME: fakeHome,
    USERPROFILE: fakeHome,
    SONAR_HOME: sonarHome,
    NO_PROXY: "127.0.0.1,localhost",
    no_proxy: "127.0.0.1,localhost",
    ...extra,
  };
}

async function runSonar(
  args: string[],
  env: Record<string, string> = baseEnv({ SONAR_TEST_KEY: TEST_API_KEY }),
  cwd: string = fakeHome,
): Promise<CliResult> {
  const proc = Bun.spawn({
    cmd: [process.execPath, CLI_ENTRY, ...args],
    env,
    cwd,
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

function writeConfig(baseUrl: string, config: Record<string, unknown> = {}): string {
  const defaultConfig: Record<string, unknown> = {
    model: "local-chat",
    providers: {
      local: { protocol: "openai", baseUrl, apiKeyEnv: "SONAR_TEST_KEY" },
    },
    models: {
      "local-chat": { provider: "local", contextWindow: 128000 },
    },
  };
  mkdirSync(sonarHome, { recursive: true });
  const filePath = join(sonarHome, "config.json");
  writeFileSync(filePath, JSON.stringify({ ...defaultConfig, ...config }, null, 2), "utf8");
  return filePath;
}

function sessionDir(): string {
  return join(sonarHome, "data", "sessions", projectSlug(fakeHome));
}

function sessionFiles(): string[] {
  if (!existsSync(sessionDir())) return [];
  return readdirSync(sessionDir())
    .filter((name) => name.endsWith(".jsonl"))
    .map((name) => join(sessionDir(), name));
}

function readSessionFile(file: string): SessionRecord[] {
  return readFileSync(file, "utf8")
    .split("\n")
    .filter((line) => line.trim().length > 0)
    .map((line) => JSON.parse(line) as SessionRecord);
}

function parseJsonLines(stdout: string): Array<Record<string, unknown>> {
  const lines = stdout.split("\n").filter((line) => line.length > 0);
  return lines.map((line) => JSON.parse(line) as Record<string, unknown>);
}

// ---------------------------------------------------------------------------
// 参数解析（纯函数，不 spawn）
// ---------------------------------------------------------------------------

describe("CLI 参数解析（parseCliArgs）", () => {
  test("无参数 → 默认摘要模式；-p / --print 与 --json 任意顺序组合", () => {
    expect(parseCliArgs([])).toEqual({ ok: true, mode: "default" });
    expect(parseCliArgs(["-p", "你好"])).toEqual({ ok: true, mode: "print", prompt: "你好", json: false });
    expect(parseCliArgs(["--print", "你好"])).toEqual({ ok: true, mode: "print", prompt: "你好", json: false });
    expect(parseCliArgs(["--json", "-p", "你好"])).toEqual({ ok: true, mode: "print", prompt: "你好", json: true });
    expect(parseCliArgs(["-p", "你好", "--json"])).toEqual({ ok: true, mode: "print", prompt: "你好", json: true });
  });

  test("-p 的取值以 -- 开头仍按提示词处理（--help / -h / 其它），不当选项解析", () => {
    expect(isHelpRequest(["--help"])).toBe(true);
    expect(isHelpRequest(["-h"])).toBe(true);
    expect(isHelpRequest(["-p", "--help"])).toBe(false);
    expect(isHelpRequest(["-p", "-h"])).toBe(false);
    expect(isHelpRequest(["-p", "x", "--help"])).toBe(true);

    expect(parseCliArgs(["-p", "--help"])).toEqual({ ok: true, mode: "print", prompt: "--help", json: false });
    expect(parseCliArgs(["-p", "-h"])).toEqual({ ok: true, mode: "print", prompt: "-h", json: false });
    expect(parseCliArgs(["-p", "--foo"])).toEqual({ ok: true, mode: "print", prompt: "--foo", json: false });
  });

  test("用法错误：缺提示词、--json 单独出现、未知参数、重复 -p、空提示词（退出码 2）", () => {
    for (const argv of [
      ["-p"],
      ["--print"],
      ["-p", "--json"],
      ["--json", "-p", "--json"],
      ["-p", "--print"],
      ["--json"],
      ["--json", "--json"],
      ["-p", "x", "-p", "y"],
      ["-p", "  "],
      ["-p", "x", "--bogus"],
    ]) {
      const parsed = parseCliArgs(argv);
      expect(parsed.ok).toBe(false);
      if (!parsed.ok) {
        expect(parsed.exitCode).toBe(2);
        expect(parsed.message).toMatch(/[\u4e00-\u9fff]/);
        expect(parsed.message).toContain("sonar --help");
      }
    }
    const unknown = parseCliArgs(["--nope"]);
    expect(unknown.ok).toBe(false);
    if (!unknown.ok) expect(unknown.message).toContain("未识别的参数：--nope");

    const flagAfterP = parseCliArgs(["-p", "--json"]);
    expect(flagAfterP.ok).toBe(false);
    if (!flagAfterP.ok) expect(flagAfterP.message).toContain("需要一个提示词");
  });
});

// ---------------------------------------------------------------------------
// 端到端：-p / --json -p
// ---------------------------------------------------------------------------

describe("sonar -p：文本流", () => {
  test("流式文本写到 stdout + 结束换行；system 只有 SYSTEM.md 原文、用户消息与 read 工具 schema（无隐藏提示词）；会话 JSONL 落盘", async () => {
    const server = startServer(() =>
      textResponse(["你好", "，来自", "假模型"], { prompt_tokens: 9, completion_tokens: 4, total_tokens: 13 }),
    );
    writeConfig(server.baseUrl);

    const result = await runSonar(["-p", "你好"]);

    expect(result.exitCode).toBe(0);
    expect(result.stderr).toBe("");
    expect(result.stdout).toBe("你好，来自假模型\n");

    // 请求：OpenAI 兼容 chat completions，流式，带 Bearer 凭据；system 只有首次运行写入的 SYSTEM.md 原文。
    expect(server.requests).toHaveLength(1);
    const request = server.requests[0] as RecordedRequest;
    expect(request.method).toBe("POST");
    expect(request.url).toBe(`${server.baseUrl}/chat/completions`);
    expect(request.headers["authorization"]).toBe(`Bearer ${TEST_API_KEY}`);
    expect(request.body.model).toBe("local-chat");
    expect(request.body.stream).toBe(true);
    expect(request.body.messages).toEqual([
      { role: "system", content: DEFAULT_SYSTEM },
      { role: "user", content: "你好" },
    ]);
    const toolNames = (request.body.tools ?? []).map((tool) => tool.function.name);
    expect(toolNames).toEqual(["read", "write", "edit", "bash", "glob", "grep"]);
    const readTool = (request.body.tools ?? [])[0]?.function;
    expect(readTool?.parameters).toMatchObject({ type: "object", required: ["path"] });
    expect(readTool?.description).toContain("2000");

    // 开箱初始化生效（SYSTEM.md 已存在），且发出的 system 逐字节等于该文件原文（无隐藏提示词）。
    expect(existsSync(join(sonarHome, "SYSTEM.md"))).toBe(true);
    expect(readFileSync(join(sonarHome, "SYSTEM.md"), "utf8")).toBe(DEFAULT_SYSTEM);

    // 会话文件：$SONAR_HOME/data/sessions/<slug>/<session-id>.jsonl，user → assistant。
    const files = sessionFiles();
    expect(files).toHaveLength(1);
    const file = files[0] as string;
    expect(file).toMatch(/\.jsonl$/);
    const records = readSessionFile(file);
    expect(records).toHaveLength(2);
    const [user, assistant] = records;
    expect(user).toMatchObject({ type: "message", parentId: null, role: "user", content: "你好" });
    expect(assistant).toMatchObject({
      type: "message",
      parentId: user?.id,
      role: "assistant",
      content: "你好，来自假模型",
      usage: { inputTokens: 9, outputTokens: 4, totalTokens: 13 },
      finishReason: "stop",
    });
    expect(assistant?.id).not.toBe(user?.id);
    expect(Number.isNaN(Date.parse(assistant?.timestamp ?? ""))).toBe(false);
  });

  test("config 里明文 apiKey 也可用（不需要环境变量）", async () => {
    const server = startServer(() => textResponse(["ok"]));
    const configPath = writeConfig(server.baseUrl, {
      providers: { local: { protocol: "openai", baseUrl: server.baseUrl, apiKey: "literal-key" } },
    });
    // 含明文 apiKey 的 config.json 必须为 0600（ticket 15）。
    chmodSync(configPath, 0o600);

    const result = await runSonar(["-p", "hi"], baseEnv());
    expect(result.exitCode).toBe(0);
    expect(result.stdout).toBe("ok\n");
    expect(server.requests[0]?.headers["authorization"]).toBe("Bearer literal-key");
  });

  test("思考增量不进 stdout（普通模式只输出文本）", async () => {
    const server = startServer(() => thinkingResponse(["先想", "再想"], ["最终", "答案"]));
    writeConfig(server.baseUrl);

    const result = await runSonar(["-p", "问题"]);
    expect(result.exitCode).toBe(0);
    expect(result.stdout).toBe("最终答案\n");
    expect(result.stderr).toBe("");
  });

  test("-p 的提示词为 --help 时作为消息发出（不打印帮助）", async () => {
    const server = startServer(() => textResponse(["收到提示词"]));
    writeConfig(server.baseUrl);

    const result = await runSonar(["-p", "--help"]);
    expect(result.exitCode).toBe(0);
    expect(result.stdout).toBe("收到提示词\n");
    expect(server.requests).toHaveLength(1);
    expect(server.requests[0]?.body.messages).toEqual([
      { role: "system", content: DEFAULT_SYSTEM },
      { role: "user", content: "--help" },
    ]);
  });
});

describe("sonar -p：read 工具调用与多步续跑", () => {
  test("模型调 read → 执行 → 结果送回模型 → 续跑出最终答复；会话有四条线性记录", async () => {
    writeFileSync(join(fakeHome, "README.md"), "# 示例项目\n声呐最小回路\n", "utf8");
    const server = startServer((_request, index) => {
      if (index === 0) {
        return toolCallResponse({
          id: "call_1",
          name: "read",
          argsChunks: ['{"pa', 'th":', '"README.md"}'],
        });
      }
      return textResponse(["总结：", "声呐最小回路"], { prompt_tokens: 30, completion_tokens: 6, total_tokens: 36 });
    });
    writeConfig(server.baseUrl);

    const result = await runSonar(["-p", "读一下 README 并总结"]);

    expect(result.exitCode).toBe(0);
    expect(result.stderr).toBe("");
    expect(result.stdout).toBe("总结：声呐最小回路\n");

    expect(server.requests).toHaveLength(2);
    const second = server.requests[1] as RecordedRequest;
    const messages = second.body.messages ?? [];
    expect(messages.map((message) => message["role"])).toEqual(["system", "user", "assistant", "tool"]);
    expect(messages[2]).toEqual({
      role: "assistant",
      content: null,
      tool_calls: [
        {
          id: "call_1",
          type: "function",
          function: { name: "read", arguments: '{"path":"README.md"}' },
        },
      ],
    });
    expect(messages[3]).toEqual({
      role: "tool",
      tool_call_id: "call_1",
      content: "# 示例项目\n声呐最小回路",
    });

    const files = sessionFiles();
    expect(files).toHaveLength(1);
    const records = readSessionFile(files[0] as string);
    expect(records.map((record) => record.role)).toEqual(["user", "assistant", "tool", "assistant"]);
    expect(records.map((record) => record.parentId)).toEqual([
      null,
      records[0]!.id,
      records[1]!.id,
      records[2]!.id,
    ]);
    expect(records[1]).toMatchObject({
      content: "",
      toolCalls: [{ id: "call_1", name: "read", arguments: '{"path":"README.md"}' }],
      finishReason: "tool_calls",
    });
    expect(records[2]).toMatchObject({
      role: "tool",
      toolCallId: "call_1",
      name: "read",
      content: "# 示例项目\n声呐最小回路",
    });
    expect(records[3]).toMatchObject({
      role: "assistant",
      content: "总结：声呐最小回路",
      finishReason: "stop",
      usage: { inputTokens: 30, outputTokens: 6, totalTokens: 36 },
    });
  });

  test("read 失败（文件不存在）也把 ok=false 结果送回模型并继续", async () => {
    const server = startServer((_request, index) => {
      if (index === 0) {
        return toolCallResponse({ id: "call_x", name: "read", argsChunks: ['{"path":"missing.txt"}'] });
      }
      return textResponse(["文件不存在，无法总结"]);
    });
    writeConfig(server.baseUrl);

    const result = await runSonar(["--json", "-p", "读一个不存在的文件"]);

    expect(result.exitCode).toBe(0);
    const events = parseJsonLines(result.stdout);
    const toolResult = events.find((event) => event["type"] === "tool_result");
    expect(toolResult).toMatchObject({ toolCallId: "call_x", name: "read", ok: false });
    expect(String(toolResult?.["content"])).toContain("文件不存在");
    expect(events.at(-1)).toMatchObject({ type: "done", reason: "stop", steps: 2 });

    const messages = server.requests[1]?.body.messages ?? [];
    expect(messages[3]).toMatchObject({ role: "tool", tool_call_id: "call_x" });
    expect(String(messages[3]?.["content"])).toContain("文件不存在");
  });
});

describe("sonar -p：Anthropic Messages 协议（protocol: anthropic）", () => {
  test("流式对话含 thinking + text + tool_use + tool_result + usage；工具续跑后请求映射正确", async () => {
    writeFileSync(join(fakeHome, "README.md"), "# 示例项目\n声呐最小回路\n", "utf8");
    const server = startServer((_request, index) => {
      if (index === 0) {
        return sseResponse([
          anthropicEvent({
            type: "message_start",
            message: {
              id: "msg_1",
              type: "message",
              role: "assistant",
              content: [],
              usage: { input_tokens: 12, output_tokens: 1 },
            },
          }),
          anthropicEvent({
            type: "content_block_start",
            index: 0,
            content_block: { type: "thinking", thinking: "" },
          }),
          anthropicEvent({
            type: "content_block_delta",
            index: 0,
            delta: { type: "thinking_delta", thinking: "需要读取 README" },
          }),
          anthropicEvent({ type: "content_block_stop", index: 0 }),
          anthropicEvent({
            type: "content_block_start",
            index: 1,
            content_block: { type: "text", text: "" },
          }),
          anthropicEvent({
            type: "content_block_delta",
            index: 1,
            delta: { type: "text_delta", text: "我先读" },
          }),
          anthropicEvent({ type: "content_block_stop", index: 1 }),
          anthropicEvent({
            type: "content_block_start",
            index: 2,
            content_block: { type: "tool_use", id: "toolu_read_1", name: "read", input: {} },
          }),
          anthropicEvent({
            type: "content_block_delta",
            index: 2,
            delta: { type: "input_json_delta", partial_json: '{"pa' },
          }),
          anthropicEvent({
            type: "content_block_delta",
            index: 2,
            delta: { type: "input_json_delta", partial_json: 'th":"README.md"}' },
          }),
          anthropicEvent({ type: "content_block_stop", index: 2 }),
          anthropicEvent({
            type: "message_delta",
            delta: { stop_reason: "tool_use" },
            usage: { output_tokens: 5 },
          }),
          anthropicEvent({ type: "message_stop" }),
        ]);
      }
      return sseResponse([
        anthropicEvent({
          type: "message_start",
          message: {
            id: "msg_2",
            type: "message",
            role: "assistant",
            content: [],
            usage: { input_tokens: 20 },
          },
        }),
        anthropicEvent({
          type: "content_block_start",
          index: 0,
          content_block: { type: "text", text: "" },
        }),
        anthropicEvent({
          type: "content_block_delta",
          index: 0,
          delta: { type: "text_delta", text: "总结：声呐最小回路" },
        }),
        anthropicEvent({ type: "content_block_stop", index: 0 }),
        anthropicEvent({
          type: "message_delta",
          delta: { stop_reason: "end_turn" },
          usage: { output_tokens: 3 },
        }),
        anthropicEvent({ type: "message_stop" }),
      ]);
    });
    const anthropicBaseUrl = `http://127.0.0.1:${server.port}`;
    writeConfig(anthropicBaseUrl, {
      providers: {
        local: { protocol: "anthropic", baseUrl: anthropicBaseUrl, apiKeyEnv: "SONAR_TEST_KEY" },
      },
      models: { "local-chat": { provider: "local" } },
    });

    const result = await runSonar(["--json", "-p", "读一下 README 并总结"]);

    expect(result.exitCode).toBe(0);
    expect(result.stderr).toBe("");
    const events = parseJsonLines(result.stdout);
    expect(events.map((event) => event["type"])).toEqual([
      "thinking",
      "text",
      "usage",
      "tool_call",
      "tool_result",
      "text",
      "usage",
      "done",
    ]);
    expect(events[0]).toEqual({ type: "thinking", step: 1, delta: "需要读取 README" });
    expect(events[1]).toEqual({ type: "text", step: 1, delta: "我先读" });
    expect(events[2]).toEqual({
      type: "usage",
      step: 1,
      usage: { inputTokens: 12, outputTokens: 5, totalTokens: 17 },
    });
    expect(events[3]).toEqual({
      type: "tool_call",
      step: 1,
      id: "toolu_read_1",
      name: "read",
      arguments: '{"path":"README.md"}',
    });
    expect(events[4]).toMatchObject({
      type: "tool_result",
      step: 1,
      toolCallId: "toolu_read_1",
      name: "read",
      ok: true,
      content: "# 示例项目\n声呐最小回路",
    });
    expect(events[5]).toEqual({ type: "text", step: 2, delta: "总结：声呐最小回路" });
    expect(events[6]).toEqual({
      type: "usage",
      step: 2,
      usage: { inputTokens: 20, outputTokens: 3, totalTokens: 23 },
    });
    expect(events[7]).toMatchObject({
      type: "done",
      reason: "stop",
      steps: 2,
      usage: { inputTokens: 32, outputTokens: 8, totalTokens: 40 },
    });

    // 请求 1：POST {origin}/v1/messages，x-api-key + anthropic-version；system 为 SYSTEM.md 原文。
    expect(server.requests).toHaveLength(2);
    const first = server.requests[0] as RecordedRequest;
    expect(first.method).toBe("POST");
    expect(first.url).toBe(`${anthropicBaseUrl}/v1/messages`);
    expect(first.headers["content-type"]).toBe("application/json");
    expect(first.headers["x-api-key"]).toBe(TEST_API_KEY);
    expect(first.headers["anthropic-version"]).toBe("2023-06-01");
    expect(first.headers["authorization"]).toBeUndefined();
    expect(first.body["model"]).toBe("local-chat");
    expect(first.body["max_tokens"]).toBe(4096);
    expect(first.body["stream"]).toBe(true);
    expect(first.body["system"]).toBe(DEFAULT_SYSTEM);
    expect(first.body["messages"]).toEqual([
      { role: "user", content: "读一下 README 并总结" },
    ]);
    const tools = first.body["tools"] as Array<Record<string, unknown>>;
    expect(tools.map((tool) => tool["name"])).toEqual(["read", "write", "edit", "bash", "glob", "grep"]);
    for (const tool of tools) {
      expect(tool["description"]).toBeTypeOf("string");
      expect(tool["input_schema"]).toMatchObject({ type: "object" });
      expect(tool["function"]).toBeUndefined();
    }
    expect(tools[0]?.["input_schema"]).toMatchObject({ required: ["path"] });

    // 请求 2：assistant tool_use block（id/name/input 为合并后的完整 JSON）+ 同一条 user 的 tool_result。
    const second = server.requests[1] as RecordedRequest;
    expect(second.url).toBe(`${anthropicBaseUrl}/v1/messages`);
    expect(second.body["messages"]).toEqual([
      { role: "user", content: "读一下 README 并总结" },
      {
        role: "assistant",
        content: [
          { type: "text", text: "我先读" },
          { type: "tool_use", id: "toolu_read_1", name: "read", input: { path: "README.md" } },
        ],
      },
      {
        role: "user",
        content: [
          {
            type: "tool_result",
            tool_use_id: "toolu_read_1",
            content: "# 示例项目\n声呐最小回路",
          },
        ],
      },
    ]);

    // 会话落盘与统一事件一致：user → assistant(toolCalls) → tool → assistant。
    const files = sessionFiles();
    expect(files).toHaveLength(1);
    const records = readSessionFile(files[0] as string);
    expect(records.map((record) => record.role)).toEqual(["user", "assistant", "tool", "assistant"]);
    expect(records[1]).toMatchObject({
      content: "我先读",
      toolCalls: [{ id: "toolu_read_1", name: "read", arguments: '{"path":"README.md"}' }],
      finishReason: "tool_use",
      usage: { inputTokens: 12, outputTokens: 5, totalTokens: 17 },
    });
    expect(records[2]).toMatchObject({
      role: "tool",
      toolCallId: "toolu_read_1",
      name: "read",
      content: "# 示例项目\n声呐最小回路",
    });
    expect(records[3]).toMatchObject({
      role: "assistant",
      content: "总结：声呐最小回路",
      finishReason: "stop",
      usage: { inputTokens: 20, outputTokens: 3, totalTokens: 23 },
    });
  });

  test("Anthropic HTTP 401：退出码 1，stderr 含状态码与脱敏摘要，不泄露 apiKey", async () => {
    const server = startServer(
      () =>
        new Response(
          JSON.stringify({
            type: "error",
            error: { type: "authentication_error", message: `invalid x-api-key: ${TEST_API_KEY}` },
          }),
          { status: 401, statusText: "Unauthorized", headers: { "content-type": "application/json" } },
        ),
    );
    const anthropicBaseUrl = `http://127.0.0.1:${server.port}`;
    writeConfig(anthropicBaseUrl, {
      providers: {
        local: { protocol: "anthropic", baseUrl: anthropicBaseUrl, apiKeyEnv: "SONAR_TEST_KEY" },
      },
      models: { "local-chat": { provider: "local" } },
    });

    const result = await runSonar(["-p", "你好"]);
    expect(result.exitCode).toBe(1);
    expect(result.stdout).toBe("");
    expect(result.stderr).toContain("HTTP 401 Unauthorized");
    expect(result.stderr).toContain("invalid x-api-key");
    expect(result.stderr).toContain("***");
    expect(result.stderr).not.toContain(TEST_API_KEY);
  });
});

describe("sonar --json -p：逐行 JSON 事件流", () => {
  test("stdout 只有 JSON 行：text / thinking / usage / done；不含非 JSON 文本", async () => {
    const server = startServer(() =>
      thinkingResponse(["思路"], ["你好", "世界"], { prompt_tokens: 3, completion_tokens: 5, total_tokens: 8 }),
    );
    writeConfig(server.baseUrl);

    const result = await runSonar(["--json", "-p", "打个招呼"]);

    expect(result.exitCode).toBe(0);
    expect(result.stderr).toBe("");
    expect(result.stdout.endsWith("\n")).toBe(true);
    const lines = result.stdout.split("\n").filter((line) => line.length > 0);
    for (const line of lines) expect(() => JSON.parse(line) as unknown).not.toThrow();

    const events = parseJsonLines(result.stdout);
    expect(events.map((event) => event["type"])).toEqual(["thinking", "text", "text", "usage", "done"]);
    expect(events[0]).toEqual({ type: "thinking", step: 1, delta: "思路" });
    expect(events.filter((event) => event["type"] === "text").map((event) => event["delta"])).toEqual(["你好", "世界"]);
    expect(events[3]).toEqual({
      type: "usage",
      step: 1,
      usage: { inputTokens: 3, outputTokens: 5, totalTokens: 8 },
    });
    const done = events.at(-1) as Record<string, unknown>;
    expect(done).toMatchObject({
      type: "done",
      reason: "stop",
      steps: 1,
      usage: { inputTokens: 3, outputTokens: 5, totalTokens: 8 },
    });
    expect(typeof done["sessionId"]).toBe("string");
    expect(typeof done["sessionFile"]).toBe("string");
    expect(existsSync(String(done["sessionFile"]))).toBe(true);
    expect(done["sessionFile"]).toBe(sessionFiles()[0] as string);
    expect(String(done["sessionId"])).toMatch(/^s-/);

    // 最终文本 = text 增量拼接；--json 模式不把裸文本混进 stdout。
    const textTogether = events
      .filter((event) => event["type"] === "text")
      .map((event) => String(event["delta"]))
      .join("");
    expect(textTogether).toBe("你好世界");
  });

  test("含工具调用的 JSON 事件流：tool_call / tool_result / text / usage / done 全部为 JSON 行", async () => {
    writeFileSync(join(fakeHome, "note.txt"), "便签内容\n", "utf8");
    const server = startServer((_request, index) => {
      if (index === 0) {
        return toolCallResponse({ id: "call_9", name: "read", argsChunks: ['{"path":"note.txt"}'] });
      }
      return textResponse(["读到了"], { prompt_tokens: 12, completion_tokens: 3, total_tokens: 15 });
    });
    writeConfig(server.baseUrl);

    const result = await runSonar(["--json", "-p", "读 note.txt"]);

    expect(result.exitCode).toBe(0);
    expect(result.stderr).toBe("");
    const events = parseJsonLines(result.stdout);
    expect(events.map((event) => event["type"])).toEqual([
      "tool_call",
      "tool_result",
      "text",
      "usage",
      "done",
    ]);
    expect(events[0]).toEqual({
      type: "tool_call",
      step: 1,
      id: "call_9",
      name: "read",
      arguments: '{"path":"note.txt"}',
    });
    expect(events[1]).toEqual({
      type: "tool_result",
      step: 1,
      toolCallId: "call_9",
      name: "read",
      ok: true,
      content: "便签内容",
    });
    expect(events[2]).toEqual({ type: "text", step: 2, delta: "读到了" });
    expect(events[3]).toEqual({
      type: "usage",
      step: 2,
      usage: { inputTokens: 12, outputTokens: 3, totalTokens: 15 },
    });
    expect(events[4]).toMatchObject({
      type: "done",
      reason: "stop",
      steps: 2,
      usage: { inputTokens: 12, outputTokens: 3, totalTokens: 15 },
    });

    const file = sessionFiles()[0] as string;
    expect(readSessionFile(file).map((record) => record.role)).toEqual([
      "user",
      "assistant",
      "tool",
      "assistant",
    ]);
  });
});

describe("sonar -p：错误与拒绝（中文报错 + 非零退出码）", () => {
  test("缺少配置文件：退出码 1，stdout 空，stderr 含「未找到配置文件」与路径", async () => {
    const result = await runSonar(["-p", "你好"]);
    expect(result.exitCode).toBe(1);
    expect(result.stdout).toBe("");
    expect(result.stderr).toContain("未找到配置文件");
    expect(result.stderr).toContain(join(sonarHome, "config.json"));
    expect(result.stderr).toMatch(/[\u4e00-\u9fff]/);
  });

  test("未配置 model：退出码 1，stderr 中文提示且列出已定义模型", async () => {
    writeConfig("http://127.0.0.1:9/v1", { model: undefined });
    const result = await runSonar(["-p", "你好"]);
    expect(result.exitCode).toBe(1);
    expect(result.stdout).toBe("");
    expect(result.stderr).toContain("未配置模型");
    expect(result.stderr).toContain("local-chat");
  });

  test("缺少凭据：apiKeyEnv 指向未设置的环境变量 → 退出码 1，中文提示含变量名", async () => {
    writeConfig("http://127.0.0.1:9/v1", {
      providers: { local: { protocol: "openai", baseUrl: "http://127.0.0.1:9/v1", apiKeyEnv: "SONAR_MISSING_KEY" } },
    });
    const result = await runSonar(["-p", "你好"], baseEnv());
    expect(result.exitCode).toBe(1);
    expect(result.stdout).toBe("");
    expect(result.stderr).toContain("缺少凭据");
    expect(result.stderr).toContain("SONAR_MISSING_KEY");
  });

  test("既没有 apiKey 也没有 apiKeyEnv：退出码 1，中文提示", async () => {
    writeConfig("http://127.0.0.1:9/v1", {
      providers: { local: { protocol: "openai", baseUrl: "http://127.0.0.1:9/v1" } },
    });
    const result = await runSonar(["-p", "你好"], baseEnv());
    expect(result.exitCode).toBe(1);
    expect(result.stderr).toContain("缺少凭据");
    expect(result.stderr).toContain("apiKey");
    expect(result.stderr).toContain("apiKeyEnv");
  });

  test("HTTP 401：退出码 1，stderr 含状态码与响应摘要且不泄露 apiKey；普通模式 stdout 空", async () => {
    const server = startServer(
      () =>
        new Response(JSON.stringify({ error: { message: `Incorrect API key provided: ${TEST_API_KEY}` } }), {
          status: 401,
          statusText: "Unauthorized",
          headers: { "content-type": "application/json" },
        }),
    );
    writeConfig(server.baseUrl);

    const result = await runSonar(["-p", "你好"]);

    expect(result.exitCode).toBe(1);
    expect(result.stdout).toBe("");
    expect(result.stderr).toContain("HTTP 401 Unauthorized");
    expect(result.stderr).toContain("Incorrect API key provided");
    expect(result.stderr).toContain("***");
    expect(result.stderr).not.toContain(TEST_API_KEY);
  });

  test("HTTP 401 且 --json：stdout 输出 error JSON 行 + stderr 中文报错，退出码 1", async () => {
    const server = startServer(
      () => new Response('{"error":{"message":"bad key"}}', { status: 403, statusText: "Forbidden" }),
    );
    writeConfig(server.baseUrl);

    const result = await runSonar(["--json", "-p", "你好"]);

    expect(result.exitCode).toBe(1);
    expect(result.stderr).toContain("HTTP 403 Forbidden");
    const events = parseJsonLines(result.stdout);
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ type: "error", code: "provider_http", step: 1 });
    expect(String(events[0]?.["message"])).toContain("HTTP 403");
    // 失败时也留下了 user 消息的会话记录，没有 assistant 消息。
    const files = sessionFiles();
    expect(files).toHaveLength(1);
    expect(readSessionFile(files[0] as string).map((record) => record.role)).toEqual(["user"]);
  });

  test("流内 error 对象：退出码 1，stderr 中文报错含错误描述", async () => {
    const server = startServer(() =>
      sseResponse([chunk({ error: { message: "rate limit exceeded", code: "rate_limit" } })]),
    );
    writeConfig(server.baseUrl);

    const result = await runSonar(["-p", "你好"]);
    expect(result.exitCode).toBe(1);
    expect(result.stderr).toContain("流内返回错误");
    expect(result.stderr).toContain("rate limit exceeded");
  });

  test("流内 error 携带 apiKey：stderr 脱敏（含 ***，不含 key 原文）", async () => {
    const server = startServer(() =>
      sseResponse([
        chunk({ error: { message: `invalid api key provided: ${TEST_API_KEY}`, code: "invalid_api_key" } }),
      ]),
    );
    writeConfig(server.baseUrl);

    const result = await runSonar(["-p", "你好"]);
    expect(result.exitCode).toBe(1);
    expect(result.stderr).toContain("流内返回错误");
    expect(result.stderr).toContain("invalid api key provided");
    expect(result.stderr).toContain("***");
    expect(result.stderr).not.toContain(TEST_API_KEY);
  });

  test("网络不可达：退出码 1，stderr 含「无法连接模型端点」与端点地址", async () => {
    const server = startServer(() => textResponse(["never"]));
    const port = server.port;
    server.close();
    servers.pop();
    writeConfig(`http://127.0.0.1:${port}/v1`);

    const result = await runSonar(["-p", "你好"]);
    expect(result.exitCode).toBe(1);
    expect(result.stdout).toBe("");
    expect(result.stderr).toContain("无法连接模型端点");
    expect(result.stderr).toContain(`http://127.0.0.1:${port}/v1/chat/completions`);
  });

  test("--json 单独使用 / -p 缺提示词：退出码 2 用法错误，不读配置", async () => {
    const jsonOnly = await runSonar(["--json"]);
    expect(jsonOnly.exitCode).toBe(2);
    expect(jsonOnly.stdout).toBe("");
    expect(jsonOnly.stderr).toContain("--json");

    const missingPrompt = await runSonar(["-p"]);
    expect(missingPrompt.exitCode).toBe(2);
    expect(missingPrompt.stderr).toContain("需要一个提示词");
    expect(existsSync(sonarHome)).toBe(false);

    // -p 后面紧跟 --json：判缺提示词，不把 --json 当提示词发出去，也不读配置。
    const flagAsPrompt = await runSonar(["-p", "--json"]);
    expect(flagAsPrompt.exitCode).toBe(2);
    expect(flagAsPrompt.stdout).toBe("");
    expect(flagAsPrompt.stderr).toContain("需要一个提示词");
    expect(existsSync(sonarHome)).toBe(false);
  });
});

describe("sonar --help：更新后的帮助文本", () => {
  test("写明 -p / --print 与 --json 可用，仍不需要配置文件", async () => {
    const result = await runSonar(["--help"]);
    expect(result.exitCode).toBe(0);
    expect(result.stderr).toBe("");
    expect(result.stdout).toContain("声呐（sonar）");
    expect(result.stdout).toContain("-p, --print");
    expect(result.stdout).toContain("--json");
    expect(result.stdout).toContain("acp");
    expect(result.stdout).toContain("config.json");
    expect(existsSync(sonarHome)).toBe(false);
  });
});

describe("sonar -p 在 permissions=ask 下：无法交互确认时自动拒绝且不挂死", () => {
  test("文本模式：工具被跳过（ok=false 拒绝结果送回模型），模型继续出最终答复", async () => {
    const server = startServer((_request, index) => {
      if (index === 0) {
        return toolCallResponse({
          id: "call_ask_read",
          name: "read",
          argsChunks: [JSON.stringify({ path: "secret.txt" })],
        });
      }
      return textResponse(["工具已跳过，仍在回答。"]);
    });
    writeConfig(server.baseUrl, { permissions: "ask" });
    writeFileSync(join(fakeHome, "secret.txt"), "TOP-SECRET-CONTENT\n", "utf8");

    const result = await runSonar(["-p", "读 secret.txt"]);

    expect(result.exitCode).toBe(0);
    expect(result.stderr).toBe("");
    expect(result.stdout).toBe("工具已跳过，仍在回答。\n");
    // 假端点收到两次请求：第二次带 tool 结果（拒绝文案），且绝不泄露被读文件内容。
    expect(server.requests).toHaveLength(2);
    const secondMessages = JSON.stringify(server.requests[1]!.body.messages);
    expect(secondMessages).toContain(PRINT_MODE_ASK_DENIED_CONTENT);
    expect(secondMessages).not.toContain("TOP-SECRET-CONTENT");
    // 会话链合法：user → assistant(tool_calls) → tool(拒绝) → assistant。
    const files = sessionFiles();
    expect(files).toHaveLength(1);
    const records = readSessionFile(files[0]!);
    expect(records.map((record) => record.role)).toEqual(["user", "assistant", "tool", "assistant"]);
    expect(records[2]).toMatchObject({
      name: "read",
      toolCallId: "call_ask_read",
      content: PRINT_MODE_ASK_DENIED_CONTENT,
    });
  });

  test("--json 模式：stdout 仍只有 JSON 事件行，tool_result ok=false + 拒绝文案，退出码 0", async () => {
    const server = startServer((_request, index) => {
      if (index === 0) {
        return toolCallResponse({
          id: "call_ask_read_json",
          name: "read",
          argsChunks: [JSON.stringify({ path: "secret.txt" })],
        });
      }
      return textResponse(["最终答复。"]);
    });
    writeConfig(server.baseUrl, { permissions: "ask" });
    writeFileSync(join(fakeHome, "secret.txt"), "TOP-SECRET-CONTENT\n", "utf8");

    const result = await runSonar(["-p", "读 secret.txt", "--json"]);

    expect(result.exitCode).toBe(0);
    expect(result.stderr).toBe("");
    const events = parseJsonLines(result.stdout);
    const toolResult = events.find((event) => event["type"] === "tool_result");
    expect(toolResult).toMatchObject({
      type: "tool_result",
      toolCallId: "call_ask_read_json",
      name: "read",
      ok: false,
      content: PRINT_MODE_ASK_DENIED_CONTENT,
    });
    expect(events.some((event) => event["type"] === "done")).toBe(true);
    expect(result.stdout).not.toContain("TOP-SECRET-CONTENT");
  });
});

// ---------------------------------------------------------------------------
// 提示词三层（ticket 07）：SYSTEM 就近优先 / AGENTS 自动注入 / 人设不设默认
// ---------------------------------------------------------------------------

describe("sonar -p：提示词三层（SYSTEM / AGENTS / persona）", () => {
  test("项目 .sonar/SYSTEM.md 覆盖全局（不拼全局）；AGENTS 全局先、工作区根后注入；不扫 .sonar 与子目录；不默认加载人设", async () => {
    const projectDir = join(tempRoot, "project");
    mkdirSync(join(projectDir, ".sonar", "personas"), { recursive: true });
    const projectSystem = "项目 SYSTEM 原文\n第二行…多字节声呐 𝄞\n\n";
    const globalSystem = "全局 SYSTEM 原文（不应被拼进来）\n";
    const globalAgents = "全局 AGENTS 约定：先读这里。\n";
    const workspaceAgents = "工作区 AGENTS 约定：再读这里。\n";

    writeFileSync(join(projectDir, ".sonar", "SYSTEM.md"), projectSystem, "utf8");
    writeFileSync(join(projectDir, ".sonar", "AGENTS.md"), "不该被读的 .sonar/AGENTS.md\n", "utf8");
    writeFileSync(join(projectDir, ".sonar", "personas", "alice.md"), "不该被默认加载的人设\n", "utf8");
    mkdirSync(join(projectDir, "sub"), { recursive: true });
    writeFileSync(join(projectDir, "sub", "AGENTS.md"), "不该被读的子目录 AGENTS.md\n", "utf8");
    writeFileSync(join(projectDir, "AGENTS.md"), workspaceAgents, "utf8");

    const server = startServer(() => textResponse(["好"]));
    writeConfig(server.baseUrl);
    writeFileSync(join(sonarHome, "AGENTS.md"), globalAgents, "utf8");
    writeFileSync(join(sonarHome, "SYSTEM.md"), globalSystem, "utf8");

    const result = await runSonar(["-p", "你好"], baseEnv({ SONAR_TEST_KEY: TEST_API_KEY }), projectDir);

    expect(result.exitCode).toBe(0);
    expect(result.stderr).toBe("");
    expect(result.stdout).toBe("好\n");
    expect(server.requests).toHaveLength(1);
    const messages = server.requests[0]!.body.messages ?? [];
    expect(messages.map((message) => message["role"])).toEqual(["system", "user", "user", "user"]);
    // system 只有项目 SYSTEM.md 原文（逐字节），不拼全局、不拼 AGENTS/persona、不加 header。
    expect(messages[0]).toEqual({ role: "system", content: projectSystem });
    expect(messages[0]?.["content"]).toBe(readFileSync(join(projectDir, ".sonar", "SYSTEM.md"), "utf8"));
    // AGENTS：全局先 → 工作区根后，作为非 system 上下文注入；随后才是用户输入。
    expect(messages[1]).toEqual({ role: "user", content: globalAgents });
    expect(messages[2]).toEqual({ role: "user", content: workspaceAgents });
    expect(messages[3]).toEqual({ role: "user", content: "你好" });

    const serialized = JSON.stringify(messages);
    expect(serialized).not.toContain("全局 SYSTEM 原文");
    expect(serialized).not.toContain("不该被读的 .sonar/AGENTS.md");
    expect(serialized).not.toContain("不该被读的子目录 AGENTS.md");
    expect(serialized).not.toContain("不该被默认加载的人设");

    // 开箱初始化不覆盖已有全局 SYSTEM.md。
    expect(readFileSync(join(sonarHome, "SYSTEM.md"), "utf8")).toBe(globalSystem);

    // 注入块落盘会话树（role=injected，不是 system），顺序在 user 之前。
    const sessionDir = join(sonarHome, "data", "sessions", projectSlug(projectDir));
    const sessionFile = join(sessionDir, readdirSync(sessionDir).find((name) => name.endsWith(".jsonl"))!);
    const records = readSessionFile(sessionFile);
    expect(records.map((record) => record.role)).toEqual(["injected", "injected", "user", "assistant"]);
    expect(records[0]).toMatchObject({ kind: "agents", label: "AGENTS.md（全局）", content: globalAgents, parentId: null });
    expect(records[1]).toMatchObject({ kind: "agents", label: "AGENTS.md（工作区）", content: workspaceAgents });
    expect(records[2]).toMatchObject({ role: "user", content: "你好" });
  });

  test("项目没有 SYSTEM.md 时回退全局原文；无 AGENTS 时请求只有 system + 用户消息（无隐藏提示词）", async () => {
    const projectDir = join(tempRoot, "project-fallback");
    mkdirSync(projectDir, { recursive: true });
    const globalSystem = "全局 SYSTEM 原文：回退用\n保留尾换行\n";
    const server = startServer(() => textResponse(["ok"]));
    writeConfig(server.baseUrl);
    writeFileSync(join(sonarHome, "SYSTEM.md"), globalSystem, "utf8");

    const result = await runSonar(["-p", "问题"], baseEnv({ SONAR_TEST_KEY: TEST_API_KEY }), projectDir);

    expect(result.exitCode).toBe(0);
    const messages = server.requests[0]!.body.messages ?? [];
    expect(messages).toEqual([
      { role: "system", content: globalSystem },
      { role: "user", content: "问题" },
    ]);
  });

  test("项目 SYSTEM.md 无读取权限（EACCES）：中文报错退出码 1，不冒原生栈、不发请求", async () => {
    if (typeof process.getuid === "function" && process.getuid() === 0) return;
    const projectDir = join(tempRoot, "project-unreadable");
    mkdirSync(join(projectDir, ".sonar"), { recursive: true });
    const systemPath = join(projectDir, ".sonar", "SYSTEM.md");
    writeFileSync(systemPath, "不可读的 SYSTEM\n", "utf8");
    const server = startServer(() => textResponse(["不应到达"]));
    writeConfig(server.baseUrl);
    chmodSync(systemPath, 0o000);
    try {
      const result = await runSonar(["-p", "你好"], baseEnv({ SONAR_TEST_KEY: TEST_API_KEY }), projectDir);
      expect(result.exitCode).toBe(1);
      expect(result.stdout).toBe("");
      expect(result.stderr).toContain("无法读取提示词文件");
      expect(result.stderr).toContain(systemPath);
      expect(result.stderr).toContain("权限不足");
      expect(result.stderr).not.toContain("    at ");
      expect(result.stderr).not.toContain("EACCES");
      expect(server.requests).toHaveLength(0);
    } finally {
      chmodSync(systemPath, 0o600);
    }
  });

  test("--json：AGENTS 注入产生 injected 审计事件，事件流从注入开始", async () => {
    const projectDir = join(tempRoot, "project-json");
    mkdirSync(projectDir, { recursive: true });
    const agents = "项目约定 JSON 模式\n";
    writeFileSync(join(projectDir, "AGENTS.md"), agents, "utf8");
    const server = startServer(() => textResponse(["答复"]));
    writeConfig(server.baseUrl);

    const result = await runSonar(["--json", "-p", "问"], baseEnv({ SONAR_TEST_KEY: TEST_API_KEY }), projectDir);

    expect(result.exitCode).toBe(0);
    expect(result.stderr).toBe("");
    const events = parseJsonLines(result.stdout);
    expect(events.map((event) => event["type"])).toEqual(["injected", "text", "done"]);
    expect(events[0]).toMatchObject({
      type: "injected",
      step: 0,
      kind: "agents",
      label: "AGENTS.md（工作区）",
      content: agents,
    });
    expect(typeof events[0]?.["id"]).toBe("string");
    // 请求体：system（首次运行默认模板）+ 注入块 + 用户消息，无额外隐藏块。
    const messages = server.requests[0]!.body.messages ?? [];
    expect(messages.map((message) => message["role"])).toEqual(["system", "user", "user"]);
    expect(messages[0]).toEqual({ role: "system", content: DEFAULT_SYSTEM });
    expect(messages[1]).toEqual({ role: "user", content: agents });
    expect(messages[2]).toEqual({ role: "user", content: "问" });
    expect(JSON.stringify(messages)).not.toContain("MUST");
    expect(JSON.stringify(messages)).not.toContain("NEVER");
  });
});
