import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ChatProvider, ChatRequest, ProviderEvent } from "@sonar/ai";
import {
  collectAgentsSources,
  findLastInjected,
  isValidPersonaName,
  PromptError,
  reloadPersonaInjection,
  resolvePersona,
  resolveSystemPrompt,
  runTurn,
  SessionStore,
  type AgentEvent,
  type SessionRecord,
} from "@sonar/core";

let tempRoot: string;
let projectDir: string;
let sonarHome: string;

beforeEach(() => {
  tempRoot = mkdtempSync(join(tmpdir(), "sonar-prompt-test-"));
  projectDir = join(tempRoot, "project");
  sonarHome = join(tempRoot, "sonar-home");
  mkdirSync(projectDir, { recursive: true });
  mkdirSync(sonarHome, { recursive: true });
});

afterEach(() => {
  rmSync(tempRoot, { recursive: true, force: true });
});

type ScriptStep = readonly ProviderEvent[];

/** 脚本化假 provider：记录每次收到的请求体快照（含 system / messages / tools）。 */
class ScriptedProvider implements ChatProvider {
  readonly model = "scripted-model";
  readonly requests: ChatRequest[] = [];
  private cursor = 0;

  constructor(private readonly script: readonly ScriptStep[]) {}

  async *streamChat(request: ChatRequest): AsyncGenerator<ProviderEvent, void, void> {
    this.requests.push({
      messages: [...request.messages],
      ...(request.tools !== undefined ? { tools: [...request.tools] } : {}),
    });
    const step = this.script[this.cursor];
    this.cursor += 1;
    if (step === undefined) throw new Error("脚本已用尽：模型被请求了多余的一步");
    for (const event of step) yield event;
  }
}

function reply(text: string): ScriptStep {
  return [
    { type: "text_delta", delta: text },
    { type: "finish", reason: "stop" },
  ];
}

async function collect(stream: AsyncIterable<AgentEvent>): Promise<AgentEvent[]> {
  const events: AgentEvent[] = [];
  for await (const event of stream) events.push(event);
  return events;
}

function makeSession(sessionId = "s-prompt-test"): SessionStore {
  let counter = 0;
  return new SessionStore({
    dataDir: join(tempRoot, "data"),
    cwd: projectDir,
    sessionId,
    now: () => new Date("2026-12-25T10:00:00.000Z"),
    generateId: () => `m-${(counter += 1)}`,
  });
}

function readSession(file: string): SessionRecord[] {
  return readFileSync(file, "utf8")
    .split("\n")
    .filter((line) => line.trim().length > 0)
    .map((line) => JSON.parse(line) as SessionRecord);
}

function writeProjectFile(relative: string, content: string): string {
  const path = join(projectDir, relative);
  mkdirSync(join(path, ".."), { recursive: true });
  writeFileSync(path, content, "utf8");
  return path;
}

function writeHomeFile(relative: string, content: string): string {
  const path = join(sonarHome, relative);
  mkdirSync(join(path, ".."), { recursive: true });
  writeFileSync(path, content, "utf8");
  return path;
}

// ---------------------------------------------------------------------------
// SYSTEM：就近优先 + 逐字节原文
// ---------------------------------------------------------------------------

describe("SYSTEM 解析：项目覆盖全局 / 无项目回退全局 / 都没有则无", () => {
  test("项目 .sonar/SYSTEM.md 存在时只用它（不拼全局）", () => {
    const projectContent = "\uFEFF  项目 SYSTEM\n\n第二行…多字节声呐 𝄞\n\n";
    const globalContent = "全局 SYSTEM\n";
    writeHomeFile("SYSTEM.md", globalContent);
    const projectPath = writeProjectFile(".sonar/SYSTEM.md", projectContent);

    const resolved = resolveSystemPrompt({ cwd: projectDir, sonarHome });
    expect(resolved).toEqual({ kind: "project", path: projectPath, content: projectContent });
    expect(resolved?.content).toBe(projectContent);
    expect(resolved?.content).not.toContain(globalContent);
    // 逐字节：不 trim、不剥 BOM、不加 header。
    expect(resolved?.content).toBe(readFileSync(projectPath, "utf8"));
    expect(resolved?.content.startsWith("\uFEFF  项目")).toBe(true);
    expect(resolved?.content.endsWith("\n\n")).toBe(true);
  });

  test("项目没有 SYSTEM.md 时回退 $SONAR_HOME/SYSTEM.md（逐字节原文）", () => {
    const globalContent = "全局 SYSTEM 原文\n  保留缩进\n";
    const globalPath = writeHomeFile("SYSTEM.md", globalContent);

    const resolved = resolveSystemPrompt({ cwd: projectDir, sonarHome });
    expect(resolved).toEqual({ kind: "global", path: globalPath, content: globalContent });
    expect(resolved?.content).toBe(readFileSync(globalPath, "utf8"));
  });

  test("项目与全局都没有 SYSTEM.md → undefined（没有代码内兜底 prompt）", () => {
    expect(resolveSystemPrompt({ cwd: projectDir, sonarHome })).toBeUndefined();
  });

  test("项目 SYSTEM 存在但为空文件：仍返回空原文（不 trim/不换成默认）", async () => {
    writeHomeFile("SYSTEM.md", "全局\n");
    writeProjectFile(".sonar/SYSTEM.md", "");
    const resolved = resolveSystemPrompt({ cwd: projectDir, sonarHome });
    expect(resolved).toMatchObject({ kind: "project", content: "" });

    // 空项目 SYSTEM 覆盖全局（不拼全局、不回退全局、不发 system message）。
    const provider = new ScriptedProvider([reply("ok")]);
    await collect(runTurn({ provider, cwd: projectDir, sonarHome }, "hi"));
    expect(provider.requests[0]!.messages).toEqual([{ role: "user", content: "hi" }]);
  });

  test("项目 SYSTEM 是目录而不是文件时忽略它、回退全局", () => {
    mkdirSync(join(projectDir, ".sonar", "SYSTEM.md"), { recursive: true });
    writeHomeFile("SYSTEM.md", "全局可用\n");
    const resolved = resolveSystemPrompt({ cwd: projectDir, sonarHome });
    expect(resolved).toMatchObject({ kind: "global", content: "全局可用\n" });
  });

  test("SYSTEM.md 存在但无读取权限（EACCES）：抛中文 PromptError（含路径，不冒原生栈）", () => {
    if (typeof process.getuid === "function" && process.getuid() === 0) return;
    const path = writeProjectFile(".sonar/SYSTEM.md", "读不到的 SYSTEM\n");
    writeHomeFile("SYSTEM.md", "全局也不该被回退\n");
    chmodSync(path, 0o000);
    try {
      let caught: unknown;
      try {
        resolveSystemPrompt({ cwd: projectDir, sonarHome });
      } catch (error) {
        caught = error;
      }
      expect(caught).toBeInstanceOf(PromptError);
      const message = (caught as Error).message;
      expect(message).toContain("无法读取提示词文件");
      expect(message).toContain(path);
      expect(message).toContain("权限不足");
      expect(message).not.toMatch(/\n\s+at /);
      expect(JSON.stringify(caught)).not.toContain("EACCES");
    } finally {
      chmodSync(path, 0o600);
    }
  });
});

// ---------------------------------------------------------------------------
// AGENTS：全局先、工作区根后、不扫子目录
// ---------------------------------------------------------------------------

describe("AGENTS 扫描：顺序 / 不扫子目录 / 空文件", () => {
  test("全局先、工作区根后，各自原文逐字节保留", () => {
    writeHomeFile("AGENTS.md", "全局约定 A\n");
    writeProjectFile("AGENTS.md", "  工作区约定 B\n\n");

    const sources = collectAgentsSources({ cwd: projectDir, sonarHome });
    expect(sources.map((source) => source.scope)).toEqual(["global", "workspace"]);
    expect(sources.map((source) => source.content)).toEqual(["全局约定 A\n", "  工作区约定 B\n\n"]);
    expect(sources.map((source) => source.label)).toEqual(["AGENTS.md（全局）", "AGENTS.md（工作区）"]);
  });

  test("不读 <cwd>/.sonar/AGENTS.md，也不递归扫任何子目录", () => {
    writeProjectFile(".sonar/AGENTS.md", "不该被读到的 .sonar 约定\n");
    writeProjectFile("sub/AGENTS.md", "不该被读到的子目录约定\n");
    writeProjectFile("a/b/c/AGENTS.md", "深层约定\n");
    writeHomeFile("sub/AGENTS.md", "home 子目录也不该读\n");

    expect(collectAgentsSources({ cwd: projectDir, sonarHome })).toEqual([]);
  });

  test("缺失或仅空白的 AGENTS 不产生源", () => {
    expect(collectAgentsSources({ cwd: projectDir, sonarHome })).toEqual([]);
    writeProjectFile("AGENTS.md", "  \n\t\n");
    writeHomeFile("AGENTS.md", "");
    expect(collectAgentsSources({ cwd: projectDir, sonarHome })).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// persona：仅项目级、无默认、非法名
// ---------------------------------------------------------------------------

describe("persona 解析：仅项目 .sonar/personas/<name>.md、无全局、无默认", () => {
  test("项目 persona 可读；没有 personas 目录/未指定人设时不加载任何默认", () => {
    expect(resolvePersona({ cwd: projectDir, name: "alice" })).toBeUndefined();

    writeProjectFile(".sonar/personas/alice.md", "你是爱丽丝。\n");
    expect(resolvePersona({ cwd: projectDir, name: "alice" })).toEqual({
      name: "alice",
      label: "人设：alice",
      path: join(projectDir, ".sonar", "personas", "alice.md"),
      content: "你是爱丽丝。\n",
    });
  });

  test("全局目录里同名 persona 不会被加载（人设不设全局）", () => {
    writeHomeFile("personas/alice.md", "全局人设不该生效\n");
    writeHomeFile(".sonar/personas/alice.md", "也不该生效\n");
    expect(resolvePersona({ cwd: projectDir, name: "alice" })).toBeUndefined();
  });

  test("非法人设名（路径穿越 / 分隔符 / 点开头 / 空名）一律拒绝", () => {
    writeProjectFile(".sonar/personas/valid.md", "ok\n");
    for (const bad of ["", " ", "../escape", "a/b", "a\\b", ".hidden", "..", "a b", "alice\n"]) {
      expect(isValidPersonaName(bad)).toBe(false);
      expect(resolvePersona({ cwd: projectDir, name: bad })).toBeUndefined();
    }
    for (const good of ["alice", "alice-2", "alice_v2", "爱丽丝"]) {
      expect(isValidPersonaName(good)).toBe(true);
    }
  });

  test("resolvePersona 对 ../escape 即使归一化目标文件存在也拒绝（诱饵文件证明守卫生效）", () => {
    // `<cwd>/.sonar/personas/../escape.md` 归一化后就是 `<cwd>/.sonar/escape.md`；必须仍被守卫拒绝。
    mkdirSync(join(projectDir, ".sonar"), { recursive: true });
    writeFileSync(join(projectDir, ".sonar", "escape.md"), "诱饵人设内容\n", "utf8");
    writeFileSync(join(projectDir, ".sonar", "alice.md"), "另一诱饵\n", "utf8");
    expect(resolvePersona({ cwd: projectDir, name: "../escape" })).toBeUndefined();
    expect(resolvePersona({ cwd: projectDir, name: "../alice" })).toBeUndefined();
    expect(isValidPersonaName("../escape")).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// runTurn：system / 注入块进入请求体，且零隐藏提示词
// ---------------------------------------------------------------------------

describe("runTurn：system prompt 只来自 SYSTEM.md 原文，零隐藏提示词", () => {
  test("无 SYSTEM.md 且无注入源：请求体没有任何 system 消息，messages 只有用户输入", async () => {
    const provider = new ScriptedProvider([reply("你好")]);
    await collect(runTurn({ provider, cwd: projectDir, sonarHome }, "打个招呼"));

    expect(provider.requests).toHaveLength(1);
    const request = provider.requests[0]!;
    expect(request.messages).toEqual([{ role: "user", content: "打个招呼" }]);
    expect(request.messages.some((message) => message.role === "system")).toBe(false);
  });

  test("system 字段逐字节等于 SYSTEM.md 原文：只传单一 system，不拼 AGENTS/persona、不加 header", async () => {
    const systemContent = "  你是测试 SYSTEM。\n保留首尾空白与尾换行 𝄞\n\n";
    writeProjectFile(".sonar/SYSTEM.md", systemContent);
    writeProjectFile("AGENTS.md", "AGENTS 约定不应进 system\n");
    writeProjectFile(".sonar/personas/alice.md", "人设内容也不应进 system\n");
    const resolved = resolveSystemPrompt({ cwd: projectDir, sonarHome });
    expect(resolved?.content).toBe(systemContent);

    const provider = new ScriptedProvider([reply("ok")]);
    await collect(
      runTurn(
        { provider, cwd: projectDir, sonarHome, system: resolved?.content, persona: "alice" },
        "问题",
      ),
    );

    const request = provider.requests[0]!;
    const systemMessages = request.messages.filter((message) => message.role === "system");
    expect(systemMessages).toEqual([{ role: "system", content: systemContent }]);
    // 逐字节相等（包含空白/多字节/尾换行），且没有混入 AGENTS/persona 或任何隐藏指令文本。
    expect(systemMessages[0]).toEqual({ role: "system", content: readFileSync(join(projectDir, ".sonar", "SYSTEM.md"), "utf8") });
    expect(String((systemMessages[0] as { content: string }).content)).not.toContain("AGENTS 约定");
    expect(String((systemMessages[0] as { content: string }).content)).not.toContain("人设内容");

    // 其余消息只有注入上下文与用户输入，没有任何额外 system。
    expect(request.messages.map((message) => message.role)).toEqual(["system", "user", "user", "user"]);
    expect(request.messages.slice(1)).toEqual([
      { role: "user", content: "AGENTS 约定不应进 system\n" },
      { role: "user", content: "人设内容也不应进 system\n" },
      { role: "user", content: "问题" },
    ]);
  });

  test("空字符串 system 不发送 system message（无 system 字段）", async () => {
    const provider = new ScriptedProvider([reply("ok")]);
    await collect(runTurn({ provider, cwd: projectDir, sonarHome, system: "" }, "hi"));
    expect(provider.requests[0]!.messages).toEqual([{ role: "user", content: "hi" }]);
  });

  test("未显式传 system 时 runTurn 按 cwd/sonarHome 解析 SYSTEM.md（项目优先，单源解析）", async () => {
    writeProjectFile(".sonar/SYSTEM.md", "项目 SYSTEM 自动解析原文\n");
    writeHomeFile("SYSTEM.md", "全局 SYSTEM 不应被用\n");
    const provider = new ScriptedProvider([reply("ok")]);
    await collect(runTurn({ provider, cwd: projectDir, sonarHome }, "问题"));
    expect(provider.requests[0]!.messages).toEqual([
      { role: "system", content: "项目 SYSTEM 自动解析原文\n" },
      { role: "user", content: "问题" },
    ]);
  });

  test("请求体绝无代码硬编码隐藏提示词：全量比对消息原文", async () => {
    const provider = new ScriptedProvider([reply("答复")]);
    await collect(runTurn({ provider, cwd: projectDir, sonarHome }, "唯一输入"));

    const messages = provider.requests[0]!.messages;
    expect(messages).toEqual([{ role: "user", content: "唯一输入" }]);
    const serialized = JSON.stringify(messages);
    // 不应出现别处硬编码的提示语/指令片段（如英文默认模板或常见 MUST/NEVER 暗门）。
    expect(serialized).not.toContain("You are a coding agent");
    expect(serialized).not.toContain("MUST");
    expect(serialized).not.toContain("NEVER");
  });
});

describe("runTurn：AGENTS 注入块写入会话树并按上下文发给模型", () => {
  test("全局先 → 工作区根后：会话树追加 injected 记录（非 system），请求以 user 上下文按序携带", async () => {
    const globalAgents = "全局约定：用中文回答。\n";
    const workspaceAgents = "工作区约定：改完跑测试。\n";
    writeHomeFile("AGENTS.md", globalAgents);
    writeProjectFile("AGENTS.md", workspaceAgents);
    writeProjectFile(".sonar/AGENTS.md", "不该被读的 .sonar 约定\n");
    writeProjectFile("sub/AGENTS.md", "不该被读的子目录约定\n");

    const provider = new ScriptedProvider([reply("收到")]);
    const session = makeSession();
    const events = await collect(runTurn({ provider, cwd: projectDir, sonarHome, session }, "开始"));

    const injectedEvents = events.filter((event) => event.type === "injected") as Array<
      Extract<AgentEvent, { type: "injected" }>
    >;
    expect(injectedEvents.map((event) => [event.kind, event.label, event.content])).toEqual([
      ["agents", "AGENTS.md（全局）", globalAgents],
      ["agents", "AGENTS.md（工作区）", workspaceAgents],
    ]);
    expect(injectedEvents.every((event) => event.step === 0 && typeof event.id === "string")).toBe(true);

    // 请求体：注入块不是 system，而是作为上下文 user 消息按全局→工作区顺序出现。
    const request = provider.requests[0]!;
    expect(request.messages.some((message) => message.role === "system")).toBe(false);
    expect(request.messages).toEqual([
      { role: "user", content: globalAgents },
      { role: "user", content: workspaceAgents },
      { role: "user", content: "开始" },
    ]);
    const serialized = JSON.stringify(request.messages);
    expect(serialized).not.toContain("不该被读");
    expect(serialized).not.toContain("全局人设");

    // 会话树 append-only：injected → injected → user → assistant，role 不是 system，parentId 连续。
    const records = readSession(session.file);
    expect(records.map((record) => record.role)).toEqual(["injected", "injected", "user", "assistant"]);
    expect(records[0]).toMatchObject({ kind: "agents", label: "AGENTS.md（全局）", content: globalAgents, parentId: null });
    expect(records[1]).toMatchObject({ kind: "agents", label: "AGENTS.md（工作区）", content: workspaceAgents });
    expect(records[2]).toMatchObject({ role: "user", content: "开始" });
    expect(records[3]).toMatchObject({ role: "assistant", content: "收到" });
    expect(records.some((record) => record.role === ("system" as string))).toBe(false);
    for (let index = 1; index < records.length; index += 1) {
      expect(records[index]?.parentId).toBe(records[index - 1]?.id);
    }
  });

  test("AGENTS 内容未变：下一回合不重复追加注入块", async () => {
    writeProjectFile("AGENTS.md", "稳定约定\n");
    const provider = new ScriptedProvider([reply("第一答"), reply("第二答")]);
    const session = makeSession();

    await collect(runTurn({ provider, cwd: projectDir, sonarHome, session }, "第一问"));
    await collect(runTurn({ provider, cwd: projectDir, sonarHome, session }, "第二问"));

    const records = readSession(session.file);
    expect(records.map((record) => record.role)).toEqual(["injected", "user", "assistant", "user", "assistant"]);
    const injected = records.filter((record) => record.role === "injected");
    expect(injected).toHaveLength(1);

    // 第二回合请求从会话已有记录起跑：注入块 + 第一轮问答 + 新问题。
    const second = provider.requests[1]!;
    expect(second.messages.map((message) => message.role)).toEqual([
      "user",
      "user",
      "assistant",
      "user",
    ]);
    expect(second.messages[0]).toEqual({ role: "user", content: "稳定约定\n" });
    expect(second.messages[1]).toEqual({ role: "user", content: "第一问" });
    expect(second.messages[2]).toEqual({ role: "assistant", content: "第一答" });
    expect(second.messages[3]).toEqual({ role: "user", content: "第二问" });
  });

  test("AGENTS 变更后下一回合前追加新注入块，旧块保留在历史里", async () => {
    writeProjectFile("AGENTS.md", "约定 V1\n");
    const provider = new ScriptedProvider([reply("答1"), reply("答2")]);
    const session = makeSession();

    await collect(runTurn({ provider, cwd: projectDir, sonarHome, session }, "问1"));
    writeProjectFile("AGENTS.md", "约定 V2（已更新）\n");
    const events2 = await collect(runTurn({ provider, cwd: projectDir, sonarHome, session }, "问2"));

    const injected2 = events2.filter((event) => event.type === "injected");
    expect(injected2).toHaveLength(1);
    expect(injected2[0]).toMatchObject({ kind: "agents", label: "AGENTS.md（工作区）", content: "约定 V2（已更新）\n" });

    // 会话文件 append-only：旧块仍在，新块追加在第二回合用户消息前。
    const records = readSession(session.file);
    expect(records.map((record) => record.role)).toEqual([
      "injected",
      "user",
      "assistant",
      "injected",
      "user",
      "assistant",
    ]);
    expect(records[0]).toMatchObject({ content: "约定 V1\n", parentId: null });
    expect(records[3]).toMatchObject({ kind: "agents", content: "约定 V2（已更新）\n" });

    // 第二回合请求同时携带旧块与新块（历史保留）与新用户消息。
    const second = provider.requests[1]!;
    expect(second.messages.map((message) => message.content)).toEqual([
      "约定 V1\n",
      "问1",
      "答1",
      "约定 V2（已更新）\n",
      "问2",
    ]);
  });

  test("AGENTS 新增全局文件时按全局→工作区顺序追加（工作区未变不重复）", async () => {
    writeProjectFile("AGENTS.md", "工作区 V1\n");
    const provider = new ScriptedProvider([reply("答1"), reply("答2")]);
    const session = makeSession();
    await collect(runTurn({ provider, cwd: projectDir, sonarHome, session }, "问1"));
    writeHomeFile("AGENTS.md", "全局 V1\n");
    await collect(runTurn({ provider, cwd: projectDir, sonarHome, session }, "问2"));

    const injected = readSession(session.file).filter((record) => record.role === "injected");
    expect(injected.map((record) => record.label)).toEqual(["AGENTS.md（工作区）", "AGENTS.md（全局）"]);
    const second = provider.requests[1]!;
    // 新全局块追加在历史之后、第二回合用户消息之前（append-only，旧块保留）。
    expect(second.messages.map((message) => message.content)).toEqual([
      "工作区 V1\n",
      "问1",
      "答1",
      "全局 V1\n",
      "问2",
    ]);
  });
});

describe("runTurn：persona 只在对话开始时注入一次；/reload 追加新块；注入链与工具链兼容", () => {
  test("对话开始注入一次 persona（项目级）；后续回合不重复；无 persona 时不加载默认", async () => {
    writeProjectFile(".sonar/personas/alice.md", "你叫爱丽丝，说话简短。\n");
    const provider = new ScriptedProvider([reply("第一答"), reply("第二答")]);
    const session = makeSession();

    const events1 = await collect(
      runTurn({ provider, cwd: projectDir, sonarHome, session, persona: "alice" }, "问1"),
    );
    expect(events1.filter((event) => event.type === "injected")).toHaveLength(1);
    await collect(runTurn({ provider, cwd: projectDir, sonarHome, session, persona: "alice" }, "问2"));

    const records = readSession(session.file);
    expect(records.map((record) => record.role)).toEqual(["injected", "user", "assistant", "user", "assistant"]);
    const personaRecords = records.filter((record) => record.role === "injected" && record.kind === "persona");
    expect(personaRecords).toHaveLength(1);
    expect(personaRecords[0]).toMatchObject({
      label: "人设：alice",
      content: "你叫爱丽丝，说话简短。\n",
    });
    expect(provider.requests[1]!.messages.map((message) => message.content)).toEqual([
      "你叫爱丽丝，说话简短。\n",
      "问1",
      "第一答",
      "问2",
    ]);

    // 未指定 persona 时，即使项目里有人设文件也不会自动加载（无默认）。
    writeProjectFile(".sonar/personas/bob.md", "你叫鲍勃。\n");
    const p2 = new ScriptedProvider([reply("ok")]);
    const s2 = makeSession("s-persona-default");
    await collect(runTurn({ provider: p2, cwd: projectDir, sonarHome, session: s2 }, "hi"));
    expect(p2.requests[0]!.messages).toEqual([{ role: "user", content: "hi" }]);
    expect(readSession(s2.file).map((record) => record.role)).toEqual(["user", "assistant"]);
  });

  test("persona 不存在 / 非法名：不注入、不崩溃、请求体无隐藏人设", async () => {
    for (const name of ["missing", "../evil", "a/b"]) {
      const provider = new ScriptedProvider([reply("ok")]);
      const session = makeSession();
      const events = await collect(
        runTurn({ provider, cwd: projectDir, sonarHome, session, persona: name }, "hi"),
      );
      expect(events.filter((event) => event.type === "injected")).toHaveLength(0);
      expect(provider.requests[0]!.messages).toEqual([{ role: "user", content: "hi" }]);
      expect(readSession(session.file).map((record) => record.role)).toEqual(["user", "assistant"]);
      rmSync(session.file, { force: true });
    }
  });

  test("/reload（reloadPersonaInjection）重载人设改动：追加新注入块、旧块保留、下一回合生效", async () => {
    writeProjectFile(".sonar/personas/alice.md", "人设 V1\n");
    const provider = new ScriptedProvider([reply("答1"), reply("答2")]);
    const session = makeSession();

    await collect(runTurn({ provider, cwd: projectDir, sonarHome, session, persona: "alice" }, "问1"));
    expect(reloadPersonaInjection(session, { cwd: projectDir, name: "alice" })).toMatchObject({ status: "unchanged" });

    writeProjectFile(".sonar/personas/alice.md", "人设 V2（已修改）\n");
    const reloaded = reloadPersonaInjection(session, { cwd: projectDir, name: "alice" });
    expect(reloaded.status).toBe("appended");
    if (reloaded.status === "appended") {
      expect(reloaded.record).toMatchObject({
        role: "injected",
        kind: "persona",
        label: "人设：alice",
        content: "人设 V2（已修改）\n",
      });
    }

    await collect(runTurn({ provider, cwd: projectDir, sonarHome, session, persona: "alice" }, "问2"));

    // 旧块（V1）保留，新块 V2 追加进会话；下一回合请求带最新人设文本。
    const records = readSession(session.file);
    const personas = records.filter((record) => record.role === "injected" && record.kind === "persona");
    expect(personas.map((record) => record.content)).toEqual(["人设 V1\n", "人设 V2（已修改）\n"]);
    const second = provider.requests[1]!;
    expect(JSON.stringify(second.messages)).toContain("人设 V2（已修改）");
    expect(JSON.stringify(second.messages)).toContain("人设 V1");
    // 仍只有一个 system 都没有：注入块不是 system。
    expect(second.messages.some((message) => message.role === "system")).toBe(false);
  });

  test("对话中途改人设文件但不 /reload：下一回合仍旧内容（不自动重注入）；/reload 后才追加新块", async () => {
    writeProjectFile(".sonar/personas/alice.md", "人设 V1\n");
    const provider = new ScriptedProvider([reply("答1"), reply("答2"), reply("答3")]);
    const session = makeSession("s-persona-gate");

    await collect(runTurn({ provider, cwd: projectDir, sonarHome, session, persona: "alice" }, "问1"));
    writeProjectFile(".sonar/personas/alice.md", "人设 V2\n");

    // 对话已开始：即便文件变了、persona 选项仍在，也不会自动注入/追加。
    const events2 = await collect(
      runTurn({ provider, cwd: projectDir, sonarHome, session, persona: "alice" }, "问2"),
    );
    expect(events2.filter((event) => event.type === "injected")).toHaveLength(0);
    const second = provider.requests[1]!;
    expect(JSON.stringify(second.messages)).toContain("人设 V1");
    expect(JSON.stringify(second.messages)).not.toContain("人设 V2");
    expect(
      readSession(session.file).filter((record) => record.role === "injected" && record.kind === "persona"),
    ).toHaveLength(1);

    // 只有 /reload 才接受破坏缓存前缀，追加新块并让下一回合生效。
    expect(reloadPersonaInjection(session, { cwd: projectDir, name: "alice" }).status).toBe("appended");
    const events3 = await collect(
      runTurn({ provider, cwd: projectDir, sonarHome, session, persona: "alice" }, "问3"),
    );
    expect(events3.filter((event) => event.type === "injected")).toHaveLength(0);
    const third = provider.requests[2]!;
    expect(JSON.stringify(third.messages)).toContain("人设 V2");
    expect(
      readSession(session.file)
        .filter((record) => record.role === "injected" && record.kind === "persona")
        .map((record) => record.content),
    ).toEqual(["人设 V1\n", "人设 V2\n"]);
  });

  test("runTurn 从会话已有记录起跑：多轮工具链（tool_call → tool）合法衔接，05 权限/中断路径不回归", async () => {
    // 第一回合：模型调工具 → 工具结果 → 最终答复。
    const provider = new ScriptedProvider([
      [
        { type: "tool_call_delta", index: 0, id: "call_1", name: "echo" },
        { type: "tool_call_delta", index: 0, argumentsDelta: '{"text":"一"}' },
        { type: "finish", reason: "tool_calls" },
      ],
      reply("第一回合答"),
      reply("第二回合答"),
    ]);
    const echo = {
      name: "echo",
      description: "回显",
      parameters: { type: "object", properties: { text: { type: "string" } }, required: ["text"] },
      execute: (args: Record<string, unknown>) => ({ ok: true, content: `echo:${String(args["text"])}` }),
    };
    const session = makeSession();

    await collect(runTurn({ provider, cwd: projectDir, sonarHome, tools: [echo], session }, "第一问"));
    await collect(runTurn({ provider, cwd: projectDir, sonarHome, tools: [echo], session }, "第二问"));

    const records = readSession(session.file);
    expect(records.map((record) => record.role)).toEqual([
      "user",
      "assistant",
      "tool",
      "assistant",
      "user",
      "assistant",
    ]);
    // 第二回合第一次模型请求（requests[2]）带完整历史，tool_call 与其 tool 结果链合法。
    const followup = provider.requests[2]!;
    expect(followup.messages.map((message) => message.role)).toEqual([
      "user",
      "assistant",
      "tool",
      "assistant",
      "user",
    ]);
    expect(followup.messages[1]).toMatchObject({
      role: "assistant",
      toolCalls: [{ id: "call_1", name: "echo", arguments: '{"text":"一"}' }],
    });
    expect(followup.messages[2]).toMatchObject({ role: "tool", toolCallId: "call_1", name: "echo", content: "echo:一" });
    expect(followup.messages[4]).toEqual({ role: "user", content: "第二问" });

    // findLastInjected 在无注入时返回 undefined。
    expect(findLastInjected(records, "agents", "AGENTS.md（工作区）")).toBeUndefined();
  });
});
