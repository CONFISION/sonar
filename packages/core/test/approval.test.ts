import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ChatProvider, ChatRequest, ProviderEvent, StreamChatOptions } from "@sonar/ai";
import {
  ABORTED_MESSAGE,
  ABORTED_TOOL_CONTENT,
  createBuiltinTools,
  runTurn,
  SessionStore,
  TOOL_DENIED_CONTENT,
  type AgentEvent,
  type SessionRecord,
  type ToolApprovalRequest,
} from "@sonar/core";

let tempRoot: string;
let projectDir: string;

beforeEach(() => {
  tempRoot = mkdtempSync(join(tmpdir(), "sonar-approval-test-"));
  projectDir = join(tempRoot, "project");
  mkdirSync(projectDir, { recursive: true });
});

afterEach(() => {
  rmSync(tempRoot, { recursive: true, force: true });
});

function makeSession(): SessionStore {
  return new SessionStore({ dataDir: join(tempRoot, "data"), cwd: projectDir });
}

/** 回放脚本事件的 provider：每次 streamChat 消费一段脚本。 */
class ScriptedProvider implements ChatProvider {
  readonly model = "scripted";
  readonly requests: ChatRequest[] = [];
  readonly signals: (AbortSignal | undefined)[] = [];
  private readonly scripts: ProviderEvent[][];
  private index = 0;

  constructor(scripts: ProviderEvent[][]) {
    this.scripts = scripts;
  }

  async *streamChat(
    request: ChatRequest,
    options?: StreamChatOptions,
  ): AsyncGenerator<ProviderEvent, void, void> {
    this.requests.push(request);
    this.signals.push(options?.signal);
    const script = this.scripts[this.index] ?? [];
    this.index += 1;
    for (const event of script) yield event;
  }
}

function toolCallTurn(id: string, name: string, args: Record<string, unknown>): ProviderEvent[] {
  return [
    { type: "tool_call_delta", index: 0, id, name },
    { type: "tool_call_delta", index: 0, argumentsDelta: JSON.stringify(args) },
    { type: "finish", reason: "tool_calls" },
  ];
}

const FINAL_TEXT: ProviderEvent[] = [
  { type: "text_delta", delta: "完成。" },
  { type: "finish", reason: "stop" },
];

function assertConsistentSession(records: readonly SessionRecord[]): void {
  for (let index = 0; index < records.length; index += 1) {
    const record = records[index]!;
    const previous = records[index - 1];
    expect(record.parentId).toBe(previous === undefined ? null : previous.id);
    if (record.role === "assistant" && record.toolCalls !== undefined) {
      const resultIds = records
        .slice(index + 1)
        .filter((item) => item.role === "tool")
        .map((item) => item.toolCallId);
      for (const call of record.toolCalls) expect(resultIds).toContain(call.id);
    }
  }
}

async function collect(
  options: Parameters<typeof runTurn>[0],
  prompt: string,
): Promise<AgentEvent[]> {
  const events: AgentEvent[] = [];
  for await (const event of runTurn(options, prompt)) events.push(event);
  return events;
}

describe("ask 模式权限审批（approveTool）", () => {
  test("拒绝：不执行工具，补 ok=false 的拒绝结果并继续回合；会话链合法", async () => {
    const provider = new ScriptedProvider([
      toolCallTurn("call_w1", "write", { path: "out.txt", content: "不应写入" }),
      FINAL_TEXT,
    ]);
    const session = makeSession();
    const approvals: ToolApprovalRequest[] = [];
    const events = await collect(
      {
        provider,
        cwd: projectDir,
        tools: createBuiltinTools(),
        session,
        approveTool: (request) => {
          approvals.push(request);
          return false;
        },
      },
      "写一个文件",
    );

    expect(approvals).toHaveLength(1);
    expect(approvals[0]).toMatchObject({ id: "call_w1", name: "write" });
    expect(JSON.parse(approvals[0]!.arguments)).toEqual({ path: "out.txt", content: "不应写入" });

    const toolResult = events.find((event) => event.type === "tool_result");
    expect(toolResult).toMatchObject({ ok: false, content: TOOL_DENIED_CONTENT, name: "write" });
    if (toolResult?.type === "tool_result") expect(toolResult.aborted).toBeUndefined();

    // 拒绝即跳过：文件没有被写。
    expect(existsSync(join(projectDir, "out.txt"))).toBe(false);
    // 模型收到拒绝结果后继续出最终答复。
    expect(provider.requests).toHaveLength(2);
    const messages = JSON.stringify(provider.requests[1]!.messages);
    expect(messages).toContain('"role":"tool"');
    expect(messages).toContain(JSON.stringify(TOOL_DENIED_CONTENT));
    expect(events.some((event) => event.type === "text" && event.delta === "完成。")).toBe(true);

    const records = [...session.list()];
    expect(records.map((record) => record.role)).toEqual(["user", "assistant", "tool", "assistant"]);
    expect(records[2]).toMatchObject({ name: "write", toolCallId: "call_w1", content: TOOL_DENIED_CONTENT });
    assertConsistentSession(records);
  });

  test("自定义拒绝文案（非交互 -p 场景）：结果文本用回调返回的 content", async () => {
    const provider = new ScriptedProvider([
      toolCallTurn("call_r1", "read", { path: "x.txt" }),
      FINAL_TEXT,
    ]);
    const events = await collect(
      {
        provider,
        cwd: projectDir,
        tools: createBuiltinTools(),
        approveTool: () => ({ allow: false, content: "非交互模式无法确认，已跳过该工具。" }),
      },
      "读文件",
    );
    const toolResult = events.find((event) => event.type === "tool_result");
    expect(toolResult).toMatchObject({ ok: false, content: "非交互模式无法确认，已跳过该工具。" });
  });

  test("允许：工具正常执行并回填 ok=true 结果", async () => {
    const provider = new ScriptedProvider([
      toolCallTurn("call_w2", "write", { path: "ok.txt", content: "hello" }),
      FINAL_TEXT,
    ]);
    const approvals: ToolApprovalRequest[] = [];
    const events = await collect(
      {
        provider,
        cwd: projectDir,
        tools: createBuiltinTools(),
        approveTool: (request) => {
          approvals.push(request);
          return true;
        },
      },
      "写文件",
    );
    expect(approvals).toHaveLength(1);
    expect(readFileSync(join(projectDir, "ok.txt"), "utf8")).toBe("hello");
    const toolResult = events.find((event) => event.type === "tool_result");
    expect(toolResult).toMatchObject({ ok: true, name: "write" });
    expect(provider.requests).toHaveLength(2);
  });

  test("一轮多个工具：逐个审批（先拒后允），各自结果按序回填", async () => {
    const provider = new ScriptedProvider([
      [
        { type: "tool_call_delta", index: 0, id: "call_a", name: "write" },
        { type: "tool_call_delta", index: 0, argumentsDelta: JSON.stringify({ path: "a.txt", content: "A" }) },
        { type: "tool_call_delta", index: 1, id: "call_b", name: "write" },
        { type: "tool_call_delta", index: 1, argumentsDelta: JSON.stringify({ path: "b.txt", content: "B" }) },
        { type: "finish", reason: "tool_calls" },
      ],
      FINAL_TEXT,
    ]);
    let count = 0;
    const events = await collect(
      {
        provider,
        cwd: projectDir,
        tools: createBuiltinTools(),
        approveTool: () => {
          count += 1;
          return count === 1 ? false : true; // 第一个拒绝，第二个允许
        },
      },
      "写两个文件",
    );
    expect(count).toBe(2);
    const results = events.filter((event) => event.type === "tool_result");
    expect(results).toHaveLength(2);
    expect(results[0]).toMatchObject({ toolCallId: "call_a", ok: false, content: TOOL_DENIED_CONTENT });
    expect(results[1]).toMatchObject({ toolCallId: "call_b", ok: true });
    expect(existsSync(join(projectDir, "a.txt"))).toBe(false);
    expect(readFileSync(join(projectDir, "b.txt"), "utf8")).toBe("B");
    expect(provider.requests).toHaveLength(2);
  });

  test("不提供 approveTool（默认 full access）：不弹审批，直接执行", async () => {
    const provider = new ScriptedProvider([
      toolCallTurn("call_w3", "write", { path: "direct.txt", content: "D" }),
      FINAL_TEXT,
    ]);
    const events = await collect({ provider, cwd: projectDir, tools: createBuiltinTools() }, "直接写");
    expect(readFileSync(join(projectDir, "direct.txt"), "utf8")).toBe("D");
    expect(events.find((event) => event.type === "tool_result")).toMatchObject({ ok: true });
  });

  test("审批回调抛异常：按拒绝处理并继续回合（不崩、不挂）", async () => {
    const provider = new ScriptedProvider([
      toolCallTurn("call_w4", "write", { path: "boom.txt", content: "X" }),
      FINAL_TEXT,
    ]);
    const events = await collect(
      {
        provider,
        cwd: projectDir,
        tools: createBuiltinTools(),
        approveTool: () => {
          throw new Error("approval backend down");
        },
      },
      "写文件",
    );
    const result = events.find((event) => event.type === "tool_result");
    expect(result).toMatchObject({ ok: false });
    if (result?.type === "tool_result") expect(result.content).toContain("工具审批回调出错");
    expect(existsSync(join(projectDir, "boom.txt"))).toBe(false);
    expect(provider.requests).toHaveLength(2);
  });

  test("审批等待被取消：不挂起，当前与剩余调用补「已中断」结果 + aborted 事件", async () => {
    const provider = new ScriptedProvider([
      toolCallTurn("call_wait", "write", { path: "wait.txt", content: "W" }),
      FINAL_TEXT,
    ]);
    const controller = new AbortController();
    const session = makeSession();
    const iter = runTurn(
      {
        provider,
        cwd: projectDir,
        tools: createBuiltinTools(),
        session,
        signal: controller.signal,
        approveTool: () => new Promise<boolean>(() => {}), // 永远等用户按键
      },
      "写文件",
    )[Symbol.asyncIterator]();

    const first = await iter.next();
    expect(first.value).toMatchObject({ type: "tool_call", name: "write" });

    // 下一次 next() 会卡在审批等待上：取消必须让它立刻以「已中断」结果脱身。
    const pending = iter.next();
    await Bun.sleep(10);
    controller.abort();
    const events: AgentEvent[] = [];
    const next = await Promise.race([
      pending,
      Bun.sleep(1000).then(() => {
        throw new Error("审批等待取消后仍挂起");
      }),
    ]);
    if (next.done !== true) events.push(next.value);
    while (true) {
      const step = await iter.next();
      if (step.done === true) break;
      events.push(step.value);
    }
    expect(events).toEqual([
      {
        type: "tool_result",
        step: 1,
        toolCallId: "call_wait",
        name: "write",
        ok: false,
        content: ABORTED_TOOL_CONTENT,
        aborted: true,
      },
      { type: "aborted", step: 1, message: ABORTED_MESSAGE },
    ]);
    expect(existsSync(join(projectDir, "wait.txt"))).toBe(false);
    const records = [...session.list()];
    expect(records.map((record) => record.role)).toEqual(["user", "assistant", "tool"]);
    assertConsistentSession(records);
  });
});
