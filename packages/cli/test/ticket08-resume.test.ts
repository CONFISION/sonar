import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { projectSlug, type SessionRecord } from "@sonar/core";
import { isHelpRequest, parseCliArgs } from "@sonar/cli";

const CLI_ENTRY = resolve(import.meta.dir, "../src/main.ts");
const TEST_API_KEY = "test-key-123";

let tempRoot: string;
let fakeHome: string;
let sonarHome: string;
const servers: FakeServer[] = [];

beforeEach(() => {
  tempRoot = mkdtempSync(join(tmpdir(), "sonar-t08-cli-"));
  fakeHome = join(tempRoot, "home");
  mkdirSync(fakeHome, { recursive: true });
  sonarHome = join(fakeHome, ".sonar");
});

afterEach(() => {
  while (servers.length > 0) servers.pop()?.close();
  rmSync(tempRoot, { recursive: true, force: true });
});

interface RecordedRequest {
  body: { messages?: Array<Record<string, unknown>>; [key: string]: unknown };
}

interface FakeServer {
  readonly baseUrl: string;
  readonly requests: RecordedRequest[];
  close(): void;
}

function startServer(reply: (lastUser: string, index: number) => string): FakeServer {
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
      const index = requests.length;
      requests.push({ body });
      const messages = body.messages ?? [];
      let lastUser = "";
      for (let i = messages.length - 1; i >= 0; i -= 1) {
        if (messages[i]?.["role"] === "user" && typeof messages[i]?.["content"] === "string") {
          lastUser = messages[i]!["content"] as string;
          break;
        }
      }
      const answer = reply(lastUser, index);
      const encoder = new TextEncoder();
      const chunks = [
        `data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: answer }, finish_reason: null }] })}\n\n`,
        `data: ${JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: "stop" }] })}\n\n`,
        "data: [DONE]\n\n",
      ];
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          for (const chunk of chunks) controller.enqueue(encoder.encode(chunk));
          controller.close();
        },
      });
      return new Response(stream, { status: 200, headers: { "content-type": "text/event-stream" } });
    },
  });
  const port = server.port;
  const fake: FakeServer = {
    baseUrl: `http://127.0.0.1:${port}/v1`,
    requests,
    close: () => server.stop(true),
  };
  servers.push(fake);
  return fake;
}

function writeConfig(baseUrl: string): void {
  mkdirSync(sonarHome, { recursive: true });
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

function envFor(extra: Record<string, string> = {}): Record<string, string> {
  return {
    PATH: process.env["PATH"] ?? "",
    HOME: fakeHome,
    USERPROFILE: fakeHome,
    SONAR_HOME: sonarHome,
    SONAR_TEST_KEY: TEST_API_KEY,
    NO_PROXY: "127.0.0.1,localhost",
    no_proxy: "127.0.0.1,localhost",
    ...extra,
  };
}

async function runSonar(
  args: string[],
  env: Record<string, string> = envFor(),
): Promise<{ exitCode: number; stdout: string; stderr: string }> {
  const proc = Bun.spawn({
    cmd: [process.execPath, CLI_ENTRY, ...args],
    env,
    cwd: fakeHome,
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

function sessionDir(): string {
  return join(sonarHome, "data", "sessions", projectSlug(fakeHome));
}

function sessionFiles(): string[] {
  if (!existsSync(sessionDir())) return [];
  return readdirSync(sessionDir())
    .filter((name) => name.endsWith(".jsonl"))
    .sort()
    .map((name) => join(sessionDir(), name));
}

function readSession(file: string): SessionRecord[] {
  return readFileSync(file, "utf8")
    .split("\n")
    .filter((line) => line.trim().length > 0)
    .map((line) => JSON.parse(line) as SessionRecord);
}

function sessionIdOf(file: string): string {
  const name = file.split("/").pop() ?? "";
  return name.replace(/\.jsonl$/, "");
}

function parseJsonLines(stdout: string): Array<Record<string, unknown>> {
  return stdout
    .split("\n")
    .filter((line) => line.length > 0)
    .map((line) => JSON.parse(line) as Record<string, unknown>);
}

describe("CLI --resume 参数解析与帮助", () => {
  test("parseCliArgs 支持 --resume、--resume=<id>、与 -p/--json 组合；旧行为保持精确形状", () => {
    expect(parseCliArgs([])).toEqual({ ok: true, mode: "default" });
    expect(parseCliArgs(["--resume"])).toEqual({ ok: true, mode: "default", resume: {} });
    expect(parseCliArgs(["--resume", "s-1"])).toEqual({
      ok: true,
      mode: "default",
      resume: { sessionId: "s-1" },
    });
    expect(parseCliArgs(["--resume=s-2"])).toEqual({
      ok: true,
      mode: "default",
      resume: { sessionId: "s-2" },
    });
    expect(parseCliArgs(["-p", "你好"])).toEqual({ ok: true, mode: "print", prompt: "你好", json: false });
    expect(parseCliArgs(["--resume", "s-1", "--json", "-p", "继续"])).toEqual({
      ok: true,
      mode: "print",
      prompt: "继续",
      json: true,
      resume: { sessionId: "s-1" },
    });
    expect(parseCliArgs(["--resume", "-p", "继续"])).toEqual({
      ok: true,
      mode: "print",
      prompt: "继续",
      json: false,
      resume: {},
    });
    expect(parseCliArgs(["-p", "继续", "--resume"])).toEqual({
      ok: true,
      mode: "print",
      prompt: "继续",
      json: false,
      resume: {},
    });

    for (const argv of [
      ["--resume", "s-1", "--resume", "s-2"],
      ["--resume="],
      ["--resume", "--json"],
    ]) {
      const parsed = parseCliArgs(argv);
      expect(parsed.ok).toBe(false);
      if (!parsed.ok) {
        expect(parsed.exitCode).toBe(2);
        expect(parsed.message).toMatch(/[\u4e00-\u9fff]/);
      }
    }
    expect(isHelpRequest(["--resume", "--help"])).toBe(true);
    expect(isHelpRequest(["--help"])).toBe(true);
  });

  test("--help 帮助文本包含 --resume 用法", async () => {
    const result = await runSonar(["--help"]);
    expect(result.exitCode).toBe(0);
    expect(result.stdout).toContain("--resume");
    expect(result.stdout).toContain("恢复旧会话");
    expect(existsSync(sonarHome)).toBe(false);
  });
});

describe("sonar --resume：从旧会话当前分支接着聊（-p 文本 / --json）", () => {
  test("按 id 恢复：请求带旧分支上下文、追加到同一文件（append-only）、parentId 正确；--json 同文件", async () => {
    const server = startServer((lastUser) => `答复：${lastUser}`);
    writeConfig(server.baseUrl);

    // 1) 新会话：-p 第一问
    const first = await runSonar(["-p", "第一问"]);
    expect(first.exitCode).toBe(0);
    expect(first.stdout).toBe("答复：第一问\n");
    const filesAfterFirst = sessionFiles();
    expect(filesAfterFirst).toHaveLength(1);
    const file = filesAfterFirst[0]!;
    const sessionId = sessionIdOf(file);
    const beforeBytes = readFileSync(file);
    const beforeRecords = readSession(file);
    expect(beforeRecords.map((record) => record.role)).toEqual(["user", "assistant"]);
    expect(beforeRecords[1]?.parentId).toBe(beforeRecords[0]?.id);

    // 2) --resume <id> -p 第二问（文本模式）
    const second = await runSonar(["--resume", sessionId, "-p", "第二问"]);
    expect(second.exitCode).toBe(0);
    expect(second.stderr).toBe("");
    expect(second.stdout).toBe("答复：第二问\n");
    // 请求上下文：旧分支 user/assistant + 新 user（按顺序）；system 只来自 SYSTEM.md
    const resumedRequest = server.requests[1]!.body;
    const pairs = (resumedRequest.messages ?? []).map((message) => ({
      role: String(message["role"]),
      content: typeof message["content"] === "string" ? message["content"] : JSON.stringify(message["content"]),
    }));
    expect(pairs[0]?.role).toBe("system");
    expect(pairs.slice(1)).toEqual([
      { role: "user", content: "第一问" },
      { role: "assistant", content: "答复：第一问" },
      { role: "user", content: "第二问" },
    ]);
    // 同一文件、旧行逐字节不变、追加的新消息 parentId 链正确
    expect(sessionFiles()).toEqual([file]);
    const afterText = readFileSync(file);
    expect(afterText.subarray(0, beforeBytes.length).equals(beforeBytes)).toBe(true);
    const afterTextRecords = readSession(file);
    expect(afterTextRecords.map((record) => record.role)).toEqual([
      "user",
      "assistant",
      "user",
      "assistant",
    ]);
    const newUser = afterTextRecords[2]!;
    const newAssistant = afterTextRecords[3]!;
    expect(newUser).toMatchObject({ content: "第二问", parentId: beforeRecords[1]?.id });
    expect(newAssistant).toMatchObject({ content: "答复：第二问", parentId: newUser.id });

    // 3) --resume <id> --json -p 第三问：事件流 JSON 行，done 指向同一会话文件
    const third = await runSonar(["--json", "--resume", sessionId, "-p", "第三问"]);
    expect(third.exitCode).toBe(0);
    expect(third.stderr).toBe("");
    const events = parseJsonLines(third.stdout);
    expect(events.map((event) => event["type"])).toContain("text");
    const done = events.at(-1)!;
    expect(done).toMatchObject({ type: "done", sessionId, sessionFile: file });
    const thirdRequest = server.requests[2]!.body;
    const serialized = JSON.stringify(thirdRequest);
    expect(serialized).toContain("第一问");
    expect(serialized).toContain("答复：第一问");
    expect(serialized).toContain("第二问");
    expect(serialized).toContain("答复：第二问");
    expect(serialized).toContain("第三问");
    // 仍是同一个文件，旧前缀仍然逐字节保留
    expect(sessionFiles()).toEqual([file]);
    const afterThird = readFileSync(file);
    expect(afterThird.subarray(0, afterText.length).equals(afterText)).toBe(true);
    const finalRecords = readSession(file);
    expect(finalRecords).toHaveLength(6);
    expect(finalRecords[5]).toMatchObject({ role: "assistant", content: "答复：第三问", parentId: finalRecords[4]?.id });
  });

  test("无参数 --resume 恢复当前项目最近更新的会话（不是最旧的那个）", async () => {
    const server = startServer((lastUser) => `答复：${lastUser}`);
    writeConfig(server.baseUrl);

    const firstSession = await runSonar(["-p", "会话一"]);
    expect(firstSession.exitCode).toBe(0);
    const firstFile = sessionFiles()[0]!;
    const firstBytes = readFileSync(firstFile);
    await Bun.sleep(30);
    const secondSession = await runSonar(["-p", "会话二"]);
    expect(secondSession.exitCode).toBe(0);
    const files = sessionFiles();
    expect(files).toHaveLength(2);
    const latestFile = files.find((file) => file !== firstFile)!;
    const latestId = sessionIdOf(latestFile);
    const latestBytes = readFileSync(latestFile);

    const resumed = await runSonar(["--resume", "-p", "最近续问"]);
    expect(resumed.exitCode).toBe(0);
    expect(resumed.stdout).toBe("答复：最近续问\n");
    const request = server.requests[2]!.body;
    const serialized = JSON.stringify(request);
    expect(serialized).toContain("会话二");
    expect(serialized).not.toContain("会话一");
    // 追加到最近会话文件；另一个会话文件完全没变
    expect(readFileSync(latestFile).subarray(0, latestBytes.length).equals(latestBytes)).toBe(true);
    expect(readFileSync(firstFile).equals(firstBytes)).toBe(true);
    const latestRecords = readSession(latestFile);
    expect(latestRecords.map((record) => record.role)).toEqual(["user", "assistant", "user", "assistant"]);
    expect(latestRecords[2]).toMatchObject({ content: "最近续问", parentId: latestRecords[1]?.id });
    expect(sessionIdOf(latestFile)).toBe(latestId);
  });
});

describe("sonar --resume：错误与坏文件（中文报错 + 非零退出码，不崩溃）", () => {
  test("不存在的会话 id：退出码 1，中文含「未找到会话」与 id，不创建新会话文件", async () => {
    const server = startServer(() => "不该被调用");
    writeConfig(server.baseUrl);
    const result = await runSonar(["--resume", "s-does-not-exist", "-p", "你好"]);
    expect(result.exitCode).toBe(1);
    expect(result.stdout).toBe("");
    expect(result.stderr).toContain("未找到会话");
    expect(result.stderr).toContain("s-does-not-exist");
    expect(result.stderr).toMatch(/[\u4e00-\u9fff]/);
    expect(server.requests).toHaveLength(0);
    expect(sessionFiles()).toEqual([]);
  });

  test("非法会话 id（路径穿越）：退出码 1，中文「非法的会话 id」", async () => {
    const server = startServer(() => "不该被调用");
    writeConfig(server.baseUrl);
    const result = await runSonar(["--resume", "../../etc/passwd", "-p", "你好"]);
    expect(result.exitCode).toBe(1);
    expect(result.stdout).toBe("");
    expect(result.stderr).toContain("非法的会话 id");
    expect(server.requests).toHaveLength(0);
  });

  test("当前项目没有可恢复会话时 --resume 无参：退出码 1，中文提示", async () => {
    const server = startServer(() => "不该被调用");
    writeConfig(server.baseUrl);
    const result = await runSonar(["--resume", "-p", "你好"]);
    expect(result.exitCode).toBe(1);
    expect(result.stdout).toBe("");
    expect(result.stderr).toContain("还没有可恢复的会话");
    expect(server.requests).toHaveLength(0);
  });

  test("坏会话文件（坏 JSON / 孤立记录）：退出码 1，中文 SessionError，不崩", async () => {
    const server = startServer(() => "不该被调用");
    writeConfig(server.baseUrl);
    mkdirSync(sessionDir(), { recursive: true });
    writeFileSync(join(sessionDir(), "s-broken.jsonl"), "{not json\n", "utf8");
    const result = await runSonar(["--resume", "s-broken", "-p", "你好"]);
    expect(result.exitCode).toBe(1);
    expect(result.stdout).toBe("");
    expect(result.stderr).toContain("无法解析");
    expect(result.stderr).toContain("s-broken.jsonl");
    expect(server.requests).toHaveLength(0);

    const orphan = JSON.stringify({
      type: "message",
      id: "m1",
      parentId: "ghost",
      role: "user",
      content: "孤立",
      timestamp: "2026-12-23T10:00:00.000Z",
    });
    writeFileSync(join(sessionDir(), "s-orphan.jsonl"), `${orphan}\n`, "utf8");
    const orphanResult = await runSonar(["--resume", "s-orphan", "-p", "你好"]);
    expect(orphanResult.exitCode).toBe(1);
    expect(orphanResult.stderr).toContain("孤立");
  });

  test("非 TTY 无 -p 的 --resume <id>：打印就绪摘要并标出恢复会话；不追加新消息", async () => {
    const server = startServer((lastUser) => `答复：${lastUser}`);
    writeConfig(server.baseUrl);
    const first = await runSonar(["-p", "一问一答"]);
    expect(first.exitCode).toBe(0);
    const file = sessionFiles()[0]!;
    const id = sessionIdOf(file);
    const before = readFileSync(file);

    const summary = await runSonar(["--resume", id]);
    expect(summary.exitCode).toBe(0);
    expect(summary.stderr).toBe("");
    expect(summary.stdout).toContain("声呐（sonar）已就绪");
    expect(summary.stdout).toContain(`恢复会话：${id}（2 条消息）`);
    expect(readFileSync(file).equals(before)).toBe(true);
  });
});
