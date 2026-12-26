import { describe, expect, test } from "bun:test";
import type { ChatProvider, ChatRequest, EffortLevel, ProviderEvent } from "@sonar/ai";
import { runTurn } from "@sonar/core";

class CaptureProvider implements ChatProvider {
  readonly model = "capture-model";
  readonly requests: ChatRequest[] = [];

  async *streamChat(request: ChatRequest): AsyncGenerator<ProviderEvent, void, void> {
    this.requests.push({
      messages: [...request.messages],
      ...(request.tools !== undefined ? { tools: [...request.tools] } : {}),
      ...(request.effort !== undefined ? { effort: request.effort } : {}),
    });
    yield { type: "text_delta", delta: "答复" };
    yield { type: "finish", reason: "stop" };
  }
}

async function requestFor(effort?: EffortLevel): Promise<ChatRequest> {
  const provider = new CaptureProvider();
  for await (const _event of runTurn(
    { provider, cwd: process.cwd(), ...(effort !== undefined ? { effort } : {}) },
    "你好",
  )) {
    // 消费完整个回合。
  }
  expect(provider.requests).toHaveLength(1);
  return provider.requests[0]!;
}

describe("core 透传 effort（无协议分叉）", () => {
  test("缺省 / off：ChatRequest 不含 effort 字段（默认行为不变）", async () => {
    expect((await requestFor()).effort).toBeUndefined();
    expect("effort" in (await requestFor("off"))).toBe(false);
  });

  test("low/medium/high：抽象 effort 透传进 ChatRequest，消息内容不变", async () => {
    for (const level of ["low", "medium", "high"] as const) {
      const request = await requestFor(level);
      expect(request.effort).toBe(level);
      expect(request.messages).toEqual([{ role: "user", content: "你好" }]);
    }
  });
});
