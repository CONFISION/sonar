/**
 * ticket 11 CLI 集成：`sonar -p` / `--json` 走同一 core 路径发现技能并捕获真实请求。
 *
 * 断言：首请求只含名称+描述目录（不含全文、system 仍逐字节仅 SYSTEM.md），
 * 模型调用 `skill` 工具后第二请求含 SKILL.md 全文；`--json` 输出 injected(kind=skills) 与工具事件。
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const CLI_ENTRY = resolve(import.meta.dir, "../src/main.ts");
const TEST_API_KEY = "test-key-123";

let tempRoot: string;
let fakeHome: string;
let sonarHome: string;
let projectDir: string;
const servers: FakeServer[] = [];

beforeEach(() => {
  tempRoot = mkdtempSync(join(tmpdir(), "sonar-t11-cli-"));
  fakeHome = join(tempRoot, "home");
  sonarHome = join(fakeHome, ".sonar");
  projectDir = join(tempRoot, "project");
  mkdirSync(fakeHome, { recursive: true });
  mkdirSync(sonarHome, { recursive: true });
  mkdirSync(projectDir, { recursive: true });
});

afterEach(() => {
  while (servers.length > 0) servers.pop()?.close();
  rmSync(tempRoot, { recursive: true, force: true });
});

// ---------------------------------------------------------------------------
// 本地假 OpenAI 兼容 SSE 端点（仅 127.0.0.1）
// ---------------------------------------------------------------------------

interface RecordedRequest {
  body: {
    messages?: Array<Record<string, unknown>>;
    tools?: Array<{ type: string; function: { name: string; description: string; parameters: unknown } }>;
    [key: string]: unknown;
  };
}

interface FakeServer {
  baseUrl: string;
  requests: RecordedRequest[];
  close: () => void;
}

function sseResponse(chunks: string[]): Response {
  const encoder = new TextEncoder();
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const item of chunks) controller.enqueue(encoder.encode(item));
      controller.close();
    },
  });
  return new Response(stream, { status: 200, headers: { "content-type": "text/event-stream" } });
}

function chunk(payload: unknown): string {
  return `data: ${JSON.stringify(payload)}\n\n`;
}

function textResponse(parts: readonly string[]): Response {
  const lines = parts.map((part) => chunk({ choices: [{ index: 0, delta: { content: part }, finish_reason: null }] }));
  lines.push(chunk({ choices: [{ index: 0, delta: {}, finish_reason: "stop" }] }));
  lines.push("data: [DONE]\n\n");
  return sseResponse(lines);
}

function toolCallResponse(call: { id: string; name: string; argsChunks: readonly string[] }): Response {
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
      const recorded: RecordedRequest = { body };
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

function writeConfig(baseUrl: string): void {
  writeFileSync(
    join(sonarHome, "config.json"),
    JSON.stringify(
      {
        model: "local-chat",
        providers: { local: { protocol: "openai", baseUrl, apiKeyEnv: "SONAR_TEST_KEY" } },
        models: { "local-chat": { provider: "local", contextWindow: 128000 } },
      },
      null,
      2,
    ),
    "utf8",
  );
}

function baseEnv(): Record<string, string> {
  return {
    PATH: process.env["PATH"] ?? "",
    HOME: fakeHome,
    USERPROFILE: fakeHome,
    SONAR_HOME: sonarHome,
    NO_PROXY: "127.0.0.1,localhost",
    no_proxy: "127.0.0.1,localhost",
    SONAR_TEST_KEY: TEST_API_KEY,
  };
}

interface CliResult {
  exitCode: number;
  stdout: string;
  stderr: string;
}

async function runSonar(args: string[], cwd: string = projectDir): Promise<CliResult> {
  const proc = Bun.spawn({
    cmd: [process.execPath, CLI_ENTRY, ...args],
    env: baseEnv(),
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

function writeProjectSkill(name: string, content: string): string {
  const dir = join(projectDir, ".sonar", "skills", name);
  mkdirSync(dir, { recursive: true });
  const path = join(dir, "SKILL.md");
  writeFileSync(path, content, "utf8");
  return path;
}

function writeGlobalSkill(name: string, content: string): string {
  const dir = join(sonarHome, "skills", name);
  mkdirSync(dir, { recursive: true });
  const path = join(dir, "SKILL.md");
  writeFileSync(path, content, "utf8");
  return path;
}

function messagesText(messages: readonly Record<string, unknown>[]): string {
  return messages.map((message) => String(message["content"] ?? "")).join("\n<<MSG>>\n");
}

const PDF_MARKER = "PDF_BODY_UNIQUE_MARKER_7f3a";
const REVIEW_MARKER = "REVIEW_BODY_UNIQUE_MARKER_9c1d";

const PDF_SKILL = `---\nname: pdf\ndescription: 整理 PDF 文档\n---\n\n# PDF 正文\n\n${PDF_MARKER}\n`;
const REVIEW_SKILL = `---\nname: review\ndescription: 代码审查清单\n---\n\n# 审查正文\n\n${REVIEW_MARKER}\n`;

describe("sonar -p：Skill 目录注入 + 按需加载全文", () => {
  test("首请求只含名称+描述（无全文），tool call 加载后第二请求含 SKILL.md 全文；system 仍是 SYSTEM.md 原文", async () => {
    const pdfPath = writeProjectSkill("pdf", PDF_SKILL);
    writeGlobalSkill("review", REVIEW_SKILL);
    const systemContent = "项目 SYSTEM 原文（逐字节）\n";
    writeFileSync(join(projectDir, ".sonar", "SYSTEM.md"), systemContent, "utf8");

    const server = startServer((_request, index) => {
      if (index === 0) {
        return toolCallResponse({ id: "call_skill_pdf", name: "skill", argsChunks: ['{"name":"pdf"}'] });
      }
      return textResponse(["已按技能处理。"]);
    });
    writeConfig(server.baseUrl);

    const result = await runSonar(["-p", "帮我处理 PDF"]);

    expect(result.exitCode).toBe(0);
    expect(result.stderr).toBe("");
    expect(result.stdout).toBe("已按技能处理。\n");
    expect(server.requests).toHaveLength(2);

    // 首请求：system 逐字节仅 SYSTEM.md；随后是技能目录（名称+描述）与用户输入。
    const firstMessages = server.requests[0]!.body.messages ?? [];
    expect(firstMessages[0]).toEqual({ role: "system", content: systemContent });
    expect(firstMessages.map((message) => message["role"])).toEqual(["system", "user", "user"]);
    const catalogMessage = firstMessages[1]!;
    expect(catalogMessage["role"]).toBe("user");
    const catalog = String(catalogMessage["content"]);
    expect(catalog).toContain("pdf");
    expect(catalog).toContain("整理 PDF 文档");
    expect(catalog).toContain("review");
    expect(catalog).toContain("代码审查清单");
    expect(catalog).not.toContain(PDF_MARKER);
    expect(catalog).not.toContain(REVIEW_MARKER);
    const firstText = messagesText(firstMessages);
    expect(firstText).not.toContain(PDF_MARKER);
    expect(firstText).not.toContain(REVIEW_MARKER);
    expect(firstMessages.filter((message) => String(message["content"]).includes("可用技能目录"))).toHaveLength(1);

    // 请求带 skill 工具 schema（6 个内置 + skill）。
    const sentTools = (server.requests[0]!.body.tools ?? []).map((tool) => tool.function.name);
    expect(sentTools).toEqual(["read", "write", "edit", "bash", "glob", "grep", "skill"]);
    const skillSpec = (server.requests[0]!.body.tools ?? []).find((tool) => tool.function.name === "skill");
    expect((skillSpec?.function.parameters as { required?: string[] }).required).toEqual(["name"]);

    // 第二请求：工具结果 = SKILL.md 全文（含 marker）；未加载的 review 全文仍不在上下文。
    const secondMessages = server.requests[1]!.body.messages ?? [];
    const toolMessages = secondMessages.filter((message) => message["role"] === "tool");
    expect(toolMessages).toHaveLength(1);
    expect(toolMessages[0]?.["tool_call_id"]).toBe("call_skill_pdf");
    expect(toolMessages[0]?.["content"]).toBe(readFileSync(pdfPath, "utf8"));
    expect(String(toolMessages[0]?.["content"])).toContain(PDF_MARKER);
    expect(messagesText(secondMessages)).not.toContain(REVIEW_MARKER);
    expect(secondMessages[0]).toEqual({ role: "system", content: systemContent });
  });

  test("--json：输出 injected(kind=skills) 事件（只含名称+描述）与工具事件；标准输出只有 JSON 行", async () => {
    const pdfPath = writeProjectSkill("pdf", PDF_SKILL);
    writeGlobalSkill("review", REVIEW_SKILL);

    const server = startServer((_request, index) => {
      if (index === 0) {
        return toolCallResponse({ id: "call_skill_pdf", name: "skill", argsChunks: ['{"name":"pdf"}'] });
      }
      return textResponse(["完成。"]);
    });
    writeConfig(server.baseUrl);

    const result = await runSonar(["-p", "处理 PDF", "--json"]);
    expect(result.exitCode).toBe(0);
    expect(result.stderr).toBe("");
    const lines = result.stdout.split("\n").filter((line) => line.trim().length > 0);
    const events = lines.map((line) => JSON.parse(line) as Record<string, unknown>);

    const injected = events.filter((event) => event["type"] === "injected");
    expect(injected).toHaveLength(1);
    expect(injected[0]).toMatchObject({ type: "injected", step: 0, kind: "skills", label: "技能目录" });
    const catalog = String(injected[0]?.["content"]);
    expect(catalog).toContain("pdf");
    expect(catalog).toContain("整理 PDF 文档");
    expect(catalog).not.toContain(PDF_MARKER);
    expect(catalog).not.toContain(REVIEW_MARKER);

    const toolCall = events.find((event) => event["type"] === "tool_call");
    expect(toolCall).toMatchObject({ name: "skill" });
    const toolResult = events.find((event) => event["type"] === "tool_result");
    expect(toolResult).toMatchObject({ name: "skill", ok: true });
    expect(String(toolResult?.["content"])).toBe(readFileSync(pdfPath, "utf8"));
    expect(events.at(-1)?.["type"]).toBe("done");

    // 同一次运行里只有一份目录注入事件；没有隐藏的 system 明文进入事件流。
    expect(JSON.stringify(events)).not.toContain(REVIEW_MARKER);
  });

  test("只有全局技能也能发现并加载；无技能时 -p 不注入目录、不注册 skill 工具", async () => {
    const globalOnly = writeGlobalSkill("review", REVIEW_SKILL);
    const server = startServer((_request, index) => {
      if (index === 0) {
        return toolCallResponse({ id: "call_skill_review", name: "skill", argsChunks: ['{"name":"review"}'] });
      }
      return textResponse(["审查完成。"]);
    });
    writeConfig(server.baseUrl);

    const result = await runSonar(["-p", "做审查"]);
    expect(result.exitCode).toBe(0);
    expect(result.stdout).toBe("审查完成。\n");
    const firstMessages = server.requests[0]!.body.messages ?? [];
    expect(messagesText(firstMessages)).toContain("代码审查清单");
    expect(messagesText(firstMessages)).not.toContain(REVIEW_MARKER);
    expect(messagesText(server.requests[1]!.body.messages ?? [])).toContain(readFileSync(globalOnly, "utf8"));

    // 清空技能目录后再次运行：不注入目录、工具仍是 6 个内置。
    rmSync(join(sonarHome, "skills"), { recursive: true, force: true });
    const server2 = startServer(() => textResponse(["纯聊天。"]));
    writeConfig(server2.baseUrl);
    const result2 = await runSonar(["-p", "你好"]);
    expect(result2.exitCode).toBe(0);
    expect(result2.stdout).toBe("纯聊天。\n");
    const noSkillMessages = server2.requests[0]!.body.messages ?? [];
    expect(messagesText(noSkillMessages)).not.toContain("可用技能目录");
    expect((server2.requests[0]!.body.tools ?? []).map((tool) => tool.function.name)).toEqual([
      "read",
      "write",
      "edit",
      "bash",
      "glob",
      "grep",
    ]);
  });
});
