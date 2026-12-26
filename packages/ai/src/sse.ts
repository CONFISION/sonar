/**
 * 最小 SSE（Server-Sent Events）解析器：把任意分块的文本/字节流切成事件。
 *
 * 只做协议解析，不关心 OpenAI 的 JSON 结构；可喂字符串流（单测）或
 * fetch 的 Uint8Array 响应体。
 */

export interface SseEvent {
  /** 事件名（缺省为 `message`）。 */
  event: string;
  /** 多行 `data:` 以换行拼接后的载荷。 */
  data: string;
  id?: string;
}

export type SseChunk = string | Uint8Array;
export type SseSource = AsyncIterable<SseChunk> | Iterable<SseChunk>;

/**
 * 解析 SSE 流：按空行切事件块，`data:` 累加、`event:`/`id:` 记录，`:` 开头的注释行忽略。
 * 行结束符支持 `\n` 与 `\r\n`；流结束时冲刷未完成的块。
 */
export async function* parseSse(source: SseSource): AsyncGenerator<SseEvent, void, void> {
  const decoder = new TextDecoder();
  let buffer = "";
  let eventName = "";
  let eventId: string | undefined;
  let dataLines: string[] = [];

  const resetBlock = (): void => {
    eventName = "";
    eventId = undefined;
    dataLines = [];
  };

  const flushBlock = (): SseEvent | undefined => {
    if (dataLines.length === 0) {
      // 只有 event: 没有 data: 的块不产生事件（SSE 载荷由 data 承载）。
      resetBlock();
      return undefined;
    }
    const event: SseEvent = { event: eventName.length > 0 ? eventName : "message", data: dataLines.join("\n") };
    if (eventId !== undefined) event.id = eventId;
    resetBlock();
    return event;
  };

  const handleLine = (rawLine: string): SseEvent | undefined => {
    const line = rawLine.endsWith("\r") ? rawLine.slice(0, -1) : rawLine;
    if (line.length === 0) return flushBlock();
    if (line.startsWith(":")) return undefined;
    const colon = line.indexOf(":");
    const field = colon === -1 ? line : line.slice(0, colon);
    let value = colon === -1 ? "" : line.slice(colon + 1);
    if (value.startsWith(" ")) value = value.slice(1);
    switch (field) {
      case "data":
        dataLines.push(value);
        break;
      case "event":
        eventName = value;
        break;
      case "id":
        eventId = value;
        break;
      default:
        break;
    }
    return undefined;
  };

  const stream = source as AsyncIterable<SseChunk>;
  for await (const chunk of stream) {
    buffer += typeof chunk === "string" ? chunk : decoder.decode(chunk, { stream: true });
    let newline = buffer.indexOf("\n");
    while (newline !== -1) {
      const rawLine = buffer.slice(0, newline);
      buffer = buffer.slice(newline + 1);
      const event = handleLine(rawLine);
      if (event !== undefined) yield event;
      newline = buffer.indexOf("\n");
    }
  }

  buffer += decoder.decode();
  if (buffer.length > 0) {
    const event = handleLine(buffer);
    if (event !== undefined) yield event;
  }
  const tail = flushBlock();
  if (tail !== undefined) yield tail;
}
