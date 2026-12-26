// ticket 09：CLI/headless 复用 core 自动压缩与用量事件（真子进程 + 本地假 OpenAI 端点）。
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import {
  COMPACTION_INSTRUCTION,
  COMPACTION_SECTIONS,
  projectSlug,
  type SessionRecord,
} from "@sonar/core";

const CLI_ENTRY = resolve(import.meta.dir, "../src/main.ts");
const TEST_API_KEY = "test-key-123";

let tempRoot: string;
let fakeHome: string;
let sonarHome: string;
let projectDir: string;
const servers: FakeServer[] = [];

beforeEach(() => {
  tempRoot = mkdtempSync(join(tmpdir(), "sonar-t09-cli-"));
  fakeHome = join(tempRoot, "home");
  sonarHome = join(fakeHome, ".sonar");
  projectDir = join(fakeHome, "project");
  mkdirSync(fakeHome, { recursive: true });
  mkdirSync(sonarHome, { recursive: true });
  mkdirSync(projectDir, { recursive: true });
});

afterEach(() => {
  while (servers.length > 0) servers.pop()?.close();
  rmSync(tempRoot, { recursive: true, force: true });
});

const SUMMARY = [
  "## 目标",
  "验证 CLI 自动压缩",
  "## 进展",
  "已触发自动压缩",
  "## 决定",
  "保留摘要与最近消息",
  "## 下一步",
  "继续回答用户",
  "## 改动文件",
  "- packages/cli/src/cli.ts",
].join("\n");

interface RecordedRequest {
  readonly method: string;
  readonly url: string;
  readonly body: {
    model?: string;
    stream?: boolean;
    messages?: Array<Record<string, unknown>>;
    tools?: unknown;
    [key: string]: unknown;
  };
}

interface FakeServer {
  readonly baseUrl: string;
  readonly requests: RecordedRequest[];
  close(): void;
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
      const recorded: RecordedRequest = { method: req.method, url: req.url, body };
      const index = requests.length;
      requests.push(recorded);
      return handler(recorded, index);
    },
  });
  const port = server.port;
  if (port === undefined) throw new Error("假服务未能绑定端口");
  const fake: FakeServer = {
    baseUrl: `http://127.0.0.1:${port}/v1`,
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

function textResponse(parts: string[], usage?: { prompt_tokens: number; completion_tokens: number; total_tokens: number }): Response {
  const lines = parts.map((part) =>
    chunk({ choices: [{ index: 0, delta: { content: part }, finish_reason: null }] }),
  );
  if (usage !== undefined) lines.push(chunk({ choices: [], usage }));
  lines.push(chunk({ choices: [{ index: 0, delta: {}, finish_reason: "stop" }] }));
  lines.push("data: [DONE]\n\n");
  return sseResponse(lines);
}

function baseEnv(extra: Record<string, string> = {}): Record<string, string> {
  return {
    PATH: process.env["PATH"] ?? "",
    HOME: fakeHome,
    USERPROFILE: fakeHome,
    SONAR_HOME: sonarHome,
    NO_PROXY: "127.0.0.1,localhost",
    no_proxy: "127.0.0.1,localhost",
    SONAR_TEST_KEY: TEST_API_KEY,
    ...extra,
  };
}

async function runSonar(args: string[], cwd: string = projectDir, extraEnv: Record<string, string> = {}) {
  const proc = Bun.spawn({
    cmd: [process.execPath, CLI_ENTRY, ...args],
    env: baseEnv(extraEnv),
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

function writeConfig(baseUrl: string, contextWindow?: number): void {
  const model: Record<string, unknown> = { provider: "local" };
  if (contextWindow !== undefined) model["contextWindow"] = contextWindow;
  writeFileSync(
    join(sonarHome, "config.json"),
    JSON.stringify(
      {
        model: "local-chat",
        providers: { local: { protocol: "openai", baseUrl, apiKeyEnv: "SONAR_TEST_KEY" } },
        models: { "local-chat": model },
      },
      null,
      2,
    ),
    "utf8",
  );
}

function writeTinySystem(): void {
  mkdirSync(join(projectDir, ".sonar"), { recursive: true });
  writeFileSync(join(projectDir, ".sonar", "SYSTEM.md"), "SYS", "utf8");
}

function parseJsonLines(stdout: string): Array<Record<string, unknown>> {
  return stdout
    .split("\n")
    .filter((line) => line.length > 0)
    .map((line) => JSON.parse(line) as Record<string, unknown>);
}

function sessionFiles(): string[] {
  const dir = join(sonarHome, "data", "sessions", projectSlug(projectDir));
  try {
    return [
      ...new Bun.Glob("*.jsonl").scanSync({ cwd: dir, absolute: true }),
    ].filter((file) => !file.endsWith(".meta.json"));
  } catch {
    return [];
  }
}

function readSessionRecords(file: string): SessionRecord[] {
  return readFileSync(file, "utf8")
    .split("\n")
    .filter((line) => line.trim().length > 0)
    .map((line) => JSON.parse(line) as SessionRecord);
}

describe("sonar -p：复用 core 自动压缩（config.contextWindow → 阈值触发 → 摘要请求 → 继续回答）", () => {
  test("--json 事件流可观察 compacted / context / usage，且压缩后请求 = 摘要 + 保留最近；system 仍仅 SYSTEM.md", async () => {
    writeTinySystem();
    const server = startServer((_request, index) => {
      if (index === 0) {
        return textResponse([SUMMARY], { prompt_tokens: 100, completion_tokens: 20, total_tokens: 120 });
      }
      return textResponse(["压缩后答复"], { prompt_tokens: 50, completion_tokens: 10, total_tokens: 60 });
    });
    // 阈值 = 4100 - 4096 = 4：system(5) + prompt(8) 已超阈值 → 请求前自动压缩。
    writeConfig(server.baseUrl, 4100);

    const result = await runSonar(["--json", "-p", "你好世界"]);
    expect(result.exitCode).toBe(0);
    expect(result.stderr).toBe("");
    const events = parseJsonLines(result.stdout);
    expect(events.map((event) => event["type"])).toEqual(["compacted", "context", "text", "usage", "done"]);

    const compacted = events[0]!;
    expect(compacted).toMatchObject({
      type: "compacted",
      step: 1,
      trigger: "auto",
      summary: SUMMARY,
      keptMessages: 1,
      usage: { inputTokens: 100, outputTokens: 20, totalTokens: 120 },
    });
    expect(compacted["beforeTokens"]).toBe(13);
    expect(compacted["afterTokens"]).toBeGreaterThan(0);
    expect(typeof compacted["id"]).toBe("string");
    expect(typeof compacted["keepFrom"]).toBe("string");

    const contextEvent = events[1]!;
    expect(contextEvent).toMatchObject({
      type: "context",
      step: 1,
      contextWindow: 4100,
      reserveTokens: 4096,
      thresholdTokens: 4,
      compacted: true,
    });
    expect(contextEvent["usedTokens"]).toBe(compacted["afterTokens"] as number);
    expect(contextEvent["breakdown"]).toMatchObject({
      system: 5,
    });

    expect(events[3]).toEqual({
      type: "usage",
      step: 1,
      usage: { inputTokens: 50, outputTokens: 10, totalTokens: 60 },
    });
    const done = events[4]!;
    expect(done).toMatchObject({
      type: "done",
      reason: "stop",
      steps: 1,
      usage: { inputTokens: 150, outputTokens: 30, totalTokens: 180 },
    });

    // 假端点收到的两次请求：0 = 压缩摘要请求（唯一 user 消息、无 system、无 tools）；
    // 1 = 正常请求（system 仍只来自 SYSTEM.md 原文 + 摘要 + 保留的当前用户消息）。
    expect(server.requests).toHaveLength(2);
    const summaryBody = server.requests[0]!.body;
    expect(summaryBody.tools).toBeUndefined();
    const summaryMessages = summaryBody.messages ?? [];
    expect(summaryMessages.map((message) => message["role"])).toEqual(["user"]);
    const summaryPrompt = String(summaryMessages[0]?.["content"] ?? "");
    expect(summaryPrompt).toContain(COMPACTION_INSTRUCTION);
    for (const section of COMPACTION_SECTIONS) expect(summaryPrompt).toContain(`## ${section}`);
    expect(summaryPrompt).toContain("你好世界");
    expect(summaryPrompt).not.toContain("SYS");

    const normalBody = server.requests[1]!.body;
    const normalMessages = normalBody.messages ?? [];
    expect(normalMessages.map((message) => message["role"])).toEqual(["system", "user", "user"]);
    expect(normalMessages[0]).toEqual({ role: "system", content: "SYS" });
    expect(normalMessages[1]).toEqual({ role: "user", content: SUMMARY });
    expect(normalMessages[2]).toEqual({ role: "user", content: "你好世界" });
    const normalJson = JSON.stringify(normalMessages);
    expect(normalJson).not.toContain(COMPACTION_INSTRUCTION);
    expect(normalJson).not.toContain("结构化摘要");

    // 会话文件：user → injected(compaction) → assistant；摘要记录标记/边界落盘。
    const files = sessionFiles();
    expect(files).toHaveLength(1);
    const records = readSessionRecords(files[0]!);
    expect(records.map((record) => record.role)).toEqual(["user", "injected", "assistant"]);
    expect(records[1]).toMatchObject({
      role: "injected",
      kind: "compaction",
      label: "压缩摘要",
      content: SUMMARY,
      keepFrom: records[0]!.id,
      usage: { inputTokens: 100, outputTokens: 20, totalTokens: 120 },
    });
    expect(records[2]).toMatchObject({ role: "assistant", content: "压缩后答复" });
  });

  test("非 --json 文本模式也复用自动压缩：stdout 只有最终文本，stderr 干净", async () => {
    writeTinySystem();
    const server = startServer((_request, index) =>
      index === 0 ? textResponse([SUMMARY]) : textResponse(["压缩后答复"]),
    );
    writeConfig(server.baseUrl, 4100);

    const result = await runSonar(["-p", "你好世界"]);
    expect(result.exitCode).toBe(0);
    expect(result.stderr).toBe("");
    expect(result.stdout).toBe("压缩后答复\n");
    expect(server.requests).toHaveLength(2);
    expect(server.requests[0]!.body.messages?.map((message) => message["role"])).toEqual(["user"]);
  });

  test("未配置 contextWindow：不启用自动压缩、不造假窗口（事件序列不出现 compacted/context）", async () => {
    writeTinySystem();
    const server = startServer(() => textResponse(["普通答复"], { prompt_tokens: 3, completion_tokens: 2, total_tokens: 5 }));
    writeConfig(server.baseUrl, undefined);

    const result = await runSonar(["--json", "-p", "你好世界"]);
    expect(result.exitCode).toBe(0);
    expect(result.stderr).toBe("");
    const events = parseJsonLines(result.stdout);
    expect(events.map((event) => event["type"])).toEqual(["text", "usage", "done"]);
    expect(server.requests).toHaveLength(1);
  });

  test("压缩摘要请求失败：--json 输出 compaction_error 错误事件 → 退出码 1，stderr 中文报错，不写摘要", async () => {
    writeTinySystem();
    const server = startServer(() => new Response("boom", { status: 500 }));
    writeConfig(server.baseUrl, 4100);

    const result = await runSonar(["--json", "-p", "你好世界"]);
    expect(result.exitCode).toBe(1);
    const events = parseJsonLines(result.stdout);
    expect(events.map((event) => event["type"])).toEqual(["error"]);
    expect(events[0]).toMatchObject({ type: "error", code: "compaction_error", step: 1 });
    expect(String(events[0]?.["message"])).toContain("自动压缩失败");
    expect(result.stderr).toContain("自动压缩失败");
    expect(result.stderr).toContain("500");
    // 只发了压缩请求；会话只有用户输入，无摘要记录。
    expect(server.requests).toHaveLength(1);
    const records = readSessionRecords(sessionFiles()[0]!);
    expect(records.map((record) => record.role)).toEqual(["user"]);
  });
});
