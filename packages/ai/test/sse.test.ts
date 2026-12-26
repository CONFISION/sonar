import { describe, expect, test } from "bun:test";
import { parseSse, type SseEvent } from "@sonar/ai";

async function collect(chunks: Iterable<string | Uint8Array>): Promise<SseEvent[]> {
  const events: SseEvent[] = [];
  for await (const event of parseSse(chunks)) events.push(event);
  return events;
}

describe("SSE 解析（parseSse）", () => {
  test("按空行切分事件块，data 载荷原样保留", async () => {
    const events = await collect([
      'data: {"a":1}\n',
      "\n",
      'data: {"b":2}\n',
      "\n",
      "data: [DONE]\n\n",
    ]);

    expect(events).toEqual([
      { event: "message", data: '{"a":1}' },
      { event: "message", data: '{"b":2}' },
      { event: "message", data: "[DONE]" },
    ]);
  });

  test("支持 CRLF 行结束符", async () => {
    const events = await collect(["data: one\r\n\r\ndata: two\r\n\r\n"]);
    expect(events.map((event) => event.data)).toEqual(["one", "two"]);
  });

  test("跨分块的行与事件被正确拼接（任意切点）", async () => {
    const whole = 'data: {"delta":"hello"}\n\ndata: {"delta":"world"}\n\n';
    for (const cut of [1, 5, 13, whole.length - 3]) {
      const events = await collect([whole.slice(0, cut), whole.slice(cut)]);
      expect(events.map((event) => event.data)).toEqual(['{"delta":"hello"}', '{"delta":"world"}']);
    }
  });

  test("忽略注释行与未知字段，支持 event: / id: 与多行 data:", async () => {
    const events = await collect([
      ": keep-alive comment\n",
      "event: custom\n",
      "id: 42\n",
      "retry: 1000\n",
      "data: line1\n",
      "data: line2\n",
      "\n",
    ]);

    expect(events).toEqual([{ event: "custom", data: "line1\nline2", id: "42" }]);
  });

  test("带冒号但无值的 data: 产生空字符串载荷", async () => {
    const events = await collect(["data:\n\n"]);
    expect(events).toEqual([{ event: "message", data: "" }]);
  });

  test("流结束时冲刷没有以空行收尾的事件", async () => {
    const events = await collect(['data: {"x":1}']);
    expect(events).toEqual([{ event: "message", data: '{"x":1}' }]);
  });

  test("没有 data 的 event 块不产生事件", async () => {
    const events = await collect(["event: ping\n\n", "data: real\n\n"]);
    expect(events).toEqual([{ event: "message", data: "real" }]);
  });

  test("Uint8Array 分块（含跨块的多字节 UTF-8）正确解码", async () => {
    const bytes = new TextEncoder().encode('data: {"text":"你好"}\n\n');
    // 故意从 UTF-8 三字节字符中间切开。
    const chunks = [bytes.slice(0, 16), bytes.slice(16, 17), bytes.slice(17)];
    const events = await collect(chunks);
    expect(events).toEqual([{ event: "message", data: '{"text":"你好"}' }]);
  });
});
