/**
 * ticket 12 测试用的「真 stdio MCP 服务器」fixture（不是 mock 客户端）。
 *
 * 运行方式：`<bun> mcp-stdio-server.mjs <mode>`，通过 stdin/stdout 行分隔 JSON-RPC 2.0 对话。
 * 环境变量：
 *   MCP_TRACE_FILE  收到的每条 JSON-RPC 消息追加写入该文件（JSONL，供断言顺序/次数）
 *   MCP_PID_FILE    启动时把自身 pid 写入该文件（供断言退出/关闭清理进程）
 *
 * 模式（默认 normal）：
 *   normal          正常握手 + 6 个工具（echo/add/fail/rpc-error/hang/noschema）
 *   bad-json        收到 initialize 时写一行非法 JSON（协议错误）
 *   early-exit      启动后立刻往 stderr 写内容并以退出码 3 退出
 *   hang-init       永不回应 initialize（超时测试）
 *   exit-after-list 正常握手 + tools/list 后延迟退出（退出码 7）
 *   paged           tools/list 分页返回（nextCursor）
 *   collision       提供清洗后会碰撞的工具名（dup.tool 与 dup/tool）
 */
import { appendFileSync, writeFileSync } from "node:fs";

const mode = process.argv[2] ?? "normal";
const traceFile = process.env.MCP_TRACE_FILE;
const pidFile = process.env.MCP_PID_FILE;

if (pidFile) writeFileSync(pidFile, String(process.pid), "utf8");

function trace(message) {
  if (!traceFile) return;
  try {
    appendFileSync(traceFile, `${JSON.stringify(message)}\n`, "utf8");
  } catch {
    // 记录失败不影响 MCP 协议行为。
  }
}

if (mode === "early-exit") {
  const leaked = process.env.MCP_SECRET ? ` token=${process.env.MCP_SECRET}` : "";
  process.stderr.write(`boom: fixture early exit requested${leaked}\n`);
  setTimeout(() => process.exit(3), 20);
}

const ECHO_TOOL = {
  name: "echo",
  description: "回显给定文本",
  inputSchema: {
    type: "object",
    properties: { text: { type: "string", description: "要回显的文本" } },
    required: ["text"],
    additionalProperties: false,
  },
};

const ADD_TOOL = {
  name: "add",
  description: "计算两数之和",
  inputSchema: {
    type: "object",
    properties: { a: { type: "number" }, b: { type: "number" } },
    required: ["a", "b"],
  },
};

const NORMAL_TOOLS = [
  ECHO_TOOL,
  ADD_TOOL,
  { name: "fail", description: "总是返回 isError 的工具", inputSchema: { type: "object" } },
  { name: "rpc-error", description: "返回 JSON-RPC 错误的工具", inputSchema: { type: "object" } },
  { name: "hang", description: "永不返回（用于超时/取消测试）", inputSchema: { type: "object" } },
  { name: "noschema", description: "未提供 inputSchema 的工具" },
];

const COLLISION_TOOLS = [
  { name: "dup.tool", description: "清洗后与 dup/tool 同名的点号工具", inputSchema: { type: "object" } },
  { name: "dup/tool", description: "清洗后与 dup.tool 同名的斜杠工具", inputSchema: { type: "object" } },
];

let initialized = false;

function send(message) {
  process.stdout.write(`${JSON.stringify(message)}\n`);
}

function sendResult(id, result) {
  send({ jsonrpc: "2.0", id, result });
}

function sendError(id, code, message) {
  send({ jsonrpc: "2.0", id, error: { code, message } });
}

function toolsForMode() {
  if (mode === "collision") return COLLISION_TOOLS;
  return NORMAL_TOOLS;
}

function handleToolsList(message, cursor) {
  if (mode === "paged") {
    if (cursor === undefined) {
      sendResult(message.id, { tools: [ECHO_TOOL], nextCursor: "page-2" });
    } else if (cursor === "page-2") {
      sendResult(message.id, { tools: [ADD_TOOL] });
    } else {
      sendResult(message.id, { tools: [] });
    }
    return;
  }
  sendResult(message.id, { tools: toolsForMode() });
  if (mode === "exit-after-list") {
    setTimeout(() => {
      process.stderr.write("after-list-exit\n");
      process.exit(7);
    }, 300);
  }
}

function handleToolsCall(message) {
  const params = message.params ?? {};
  const name = params.name;
  const args = params.arguments ?? {};
  if (name === "hang") {
    // 永不返回：由客户端的超时/取消处理。
    return;
  }
  if (name === "echo") {
    const delay = typeof args.delay === "number" && args.delay > 0 ? args.delay : 0;
    const respond = () =>
      sendResult(message.id, { content: [{ type: "text", text: `echo:${args.text ?? ""}` }] });
    if (delay > 0) {
      setTimeout(respond, delay);
    } else {
      respond();
    }
    return;
  }
  if (name === "add") {
    sendResult(message.id, {
      content: [{ type: "text", text: `sum:${Number(args.a) + Number(args.b)}` }],
    });
    return;
  }
  if (name === "fail") {
    sendResult(message.id, {
      isError: true,
      content: [{ type: "text", text: "故意失败：tool failed" }],
    });
    return;
  }
  if (name === "rpc-error") {
    sendError(message.id, -32000, "工具内部错误");
    return;
  }
  if (name === "noschema") {
    sendResult(message.id, { content: [{ type: "text", text: "noschema-ok" }] });
    return;
  }
  if (name === "dup.tool") {
    sendResult(message.id, { content: [{ type: "text", text: "dot-tool" }] });
    return;
  }
  if (name === "dup/tool") {
    sendResult(message.id, { content: [{ type: "text", text: "slash-tool" }] });
    return;
  }
  sendError(message.id, -32602, `未知工具：${String(name)}`);
}

function handleMessage(message) {
  trace(message);
  if (mode === "early-exit") return; // 不回应任何请求，20ms 后直接退出（模拟启动即崩）
  const method = message.method;

  if (method === "initialize") {
    if (mode === "bad-json") {
      process.stdout.write("这不是 JSON：坏响应\n");
      return;
    }
    if (mode === "hang-init") return;
    const params = message.params ?? {};
    sendResult(message.id, {
      protocolVersion: params.protocolVersion ?? "2025-06-18",
      capabilities: { tools: {} },
      serverInfo: { name: "sonar-mcp-fixture", version: "1.0.0" },
    });
    return;
  }

  if (method === "notifications/initialized") {
    initialized = true;
    // 握手后主动发一条 server 通知：客户端应忽略它而不打断后续请求。
    send({
      jsonrpc: "2.0",
      method: "notifications/message",
      params: { level: "info", data: "fixture-ready" },
    });
    return;
  }

  if (method === "notifications/cancelled") {
    // 只记录，不需要回应。
    return;
  }

  if (method === "tools/list") {
    if (!initialized) {
      sendError(message.id, -32002, "尚未初始化：必须先 initialize 并发送 notifications/initialized");
      return;
    }
    handleToolsList(message, message.params?.cursor);
    return;
  }

  if (method === "tools/call") {
    if (!initialized) {
      sendError(message.id, -32002, "尚未初始化：必须先 initialize 并发送 notifications/initialized");
      return;
    }
    handleToolsCall(message);
    return;
  }

  if (typeof method === "string" && message.id !== undefined) {
    sendError(message.id, -32601, `未知方法：${method}`);
  }
}

let buffer = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => {
  buffer += chunk;
  while (true) {
    const newlineIndex = buffer.indexOf("\n");
    if (newlineIndex < 0) break;
    const rawLine = buffer.slice(0, newlineIndex);
    buffer = buffer.slice(newlineIndex + 1);
    const line = rawLine.endsWith("\r") ? rawLine.slice(0, -1) : rawLine;
    if (line.trim().length === 0) continue;
    let message;
    try {
      message = JSON.parse(line);
    } catch {
      continue;
    }
    handleMessage(message);
  }
});
process.stdin.on("end", () => {
  // stdin 关闭后由客户端终止进程；这里不主动退出，便于观察退出/清理行为。
});
