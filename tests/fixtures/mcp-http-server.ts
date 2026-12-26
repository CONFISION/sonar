/**
 * ticket 12 测试用的「真 streamable HTTP MCP 服务器」fixture（Bun.serve，127.0.0.1 loopback）。
 *
 * 不是 mock 客户端：测试里真实启动 HTTP 服务，由 sonar 的 MCP HTTP 客户端用 fetch 走完整
 * POST JSON-RPC 流程（JSON 响应 / SSE 响应 / Mcp-Session-Id 回传 / 自定义 headers）。
 * 支持行为：
 *   - mode: "json" | "sse"（响应传输）
 *   - behavior: "normal" | "http-500" | "sse-bad-json" | "json-bad" | "hang-init"
 *   - requiredHeader：要求请求头精确等于给定值（不匹配回 401，且不在响应里回显该值）
 *   - 校验 Accept 必须同时包含 application/json 与 text/event-stream（缺失回 406）
 *   - 除 initialize 外要求带回 Mcp-Session-Id（缺失/不匹配回 400）
 *   - 记录全部请求（含 headers/body）供断言；DELETE 用于验证关闭时清理会话
 */
export interface HttpMcpFixtureOptions {
  readonly mode?: "json" | "sse";
  readonly behavior?: "normal" | "http-500" | "sse-bad-json" | "json-bad" | "hang-init" | "wrong-id";
  readonly requiredHeader?: { readonly name: string; readonly value: string };
}

export interface RecordedHttpMcpRequest {
  readonly httpMethod: string;
  readonly headers: Readonly<Record<string, string>>;
  readonly body?: unknown;
}

export interface HttpMcpFixture {
  readonly url: string;
  readonly sessionId: string;
  readonly requests: RecordedHttpMcpRequest[];
  readonly toolCount: number;
  stop(): void;
}

const ECHO_TOOL = {
  name: "echo",
  description: "回显给定文本",
  inputSchema: {
    type: "object",
    properties: { text: { type: "string", description: "要回显的文本" } },
    required: ["text"],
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

const TOOLS = [
  ECHO_TOOL,
  ADD_TOOL,
  { name: "fail", description: "总是返回 isError 的工具", inputSchema: { type: "object" } },
  { name: "rpc-error", description: "返回 JSON-RPC 错误的工具", inputSchema: { type: "object" } },
  { name: "hang", description: "永不返回（用于超时/取消测试）", inputSchema: { type: "object" } },
  { name: "noschema", description: "未提供 inputSchema 的工具" },
];

type JsonObject = Record<string, unknown>;

function isJsonObject(value: unknown): value is JsonObject {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function startMcpHttpFixture(options: HttpMcpFixtureOptions = {}): HttpMcpFixture {
  const mode = options.mode ?? "json";
  const behavior = options.behavior ?? "normal";
  const sessionId = `mcp-session-${Math.random().toString(36).slice(2, 10)}`;
  const requests: RecordedHttpMcpRequest[] = [];
  const encoder = new TextEncoder();

  function withSessionHeaders(extra: Record<string, string> = {}): Record<string, string> {
    return {
      "mcp-session-id": sessionId,
      ...extra,
    };
  }

  function waitForAbort(request: Request, fallbackStatus = 504): Promise<Response> {
    return new Promise<Response>((resolve) => {
      const timer = setTimeout(() => {
        resolve(new Response("fixture hang timeout", { status: fallbackStatus }));
      }, 30_000);
      const finish = (): void => {
        clearTimeout(timer);
        resolve(new Response(null, { status: 499 }));
      };
      if (request.signal.aborted) {
        finish();
        return;
      }
      request.signal.addEventListener("abort", finish, { once: true });
    });
  }

  function respondJson(message: JsonObject, payload: JsonObject): Response {
    const text = JSON.stringify(payload);
    if (behavior === "sse-bad-json") {
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(encoder.encode("event: message\ndata: 这不是 JSON <oops>\n\n"));
          controller.close();
        },
      });
      return new Response(stream, {
        status: 200,
        headers: withSessionHeaders({ "content-type": "text/event-stream; charset=utf-8" }),
      });
    }
    if (mode === "json") {
      return new Response(text, {
        status: 200,
        headers: withSessionHeaders({ "content-type": "application/json; charset=utf-8" }),
      });
    }
    const notification = JSON.stringify({
      jsonrpc: "2.0",
      method: "notifications/progress",
      params: { progressToken: "fixture", progress: 1 },
    });
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(encoder.encode(`event: message\ndata: ${notification}\n\n`));
        controller.enqueue(encoder.encode(`event: message\ndata: ${text}\n\n`));
        controller.close();
      },
    });
    return new Response(stream, {
      status: 200,
      headers: withSessionHeaders({ "content-type": "text/event-stream; charset=utf-8" }),
    });
  }

  function resultResponse(message: JsonObject, result: unknown): Response {
    return respondJson(message, { jsonrpc: "2.0", id: message["id"], result });
  }

  function errorResponse(message: JsonObject, code: number, errorMessage: string): Response {
    return respondJson(message, {
      jsonrpc: "2.0",
      id: message["id"],
      error: { code, message: errorMessage },
    });
  }

  const server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    idleTimeout: 60,
    async fetch(request: Request): Promise<Response> {
      const headers: Record<string, string> = {};
      for (const [key, value] of request.headers.entries()) headers[key.toLowerCase()] = value;

      if (request.method === "DELETE") {
        requests.push({ httpMethod: "DELETE", headers });
        if (headers["mcp-session-id"] !== sessionId) {
          return new Response("missing or invalid Mcp-Session-Id", { status: 400 });
        }
        return new Response(null, { status: 200, headers: withSessionHeaders() });
      }

      if (request.method !== "POST") {
        return new Response("method not allowed", { status: 405 });
      }

      let rawText = "";
      let parsed: unknown;
      try {
        rawText = await request.text();
        parsed = JSON.parse(rawText);
      } catch {
        requests.push({ httpMethod: "POST", headers });
        return new Response("bad json body", { status: 400 });
      }
      const message = isJsonObject(parsed) ? parsed : {};
      requests.push({
        httpMethod: "POST",
        headers,
        body: isJsonObject(parsed) ? { ...message } : parsed,
      });

      const accept = headers["accept"] ?? "";
      const contentType = headers["content-type"] ?? "";
      const isClientRequest = true;
      if (isClientRequest) {
        if (!accept.includes("application/json") || !accept.includes("text/event-stream")) {
          return new Response("Accept 头必须同时包含 application/json 与 text/event-stream", { status: 406 });
        }
        if (!contentType.toLowerCase().includes("application/json")) {
          return new Response("Content-Type 必须为 application/json", { status: 415 });
        }
        if (options.requiredHeader !== undefined) {
          if (headers[options.requiredHeader.name.toLowerCase()] !== options.requiredHeader.value) {
            return new Response("required header missing or mismatch", { status: 401 });
          }
        }
      }

      if (behavior === "http-500") {
        const auth = headers["authorization"];
        const body = auth ? `mock server exploded (echoed auth: ${auth})` : "mock server exploded";
        return new Response(body, {
          status: 500,
          statusText: "Internal Server Error",
          headers: withSessionHeaders({ "content-type": "text/plain; charset=utf-8" }),
        });
      }

      const method = message["method"];
      const id = message["id"];

      // JSON-RPC 通知（无 id）：初始化通知等，回 202 空响应。
      if (typeof method === "string" && (id === undefined || id === null)) {
        if (method !== "initialize" && headers["mcp-session-id"] !== sessionId) {
          return new Response("missing or invalid Mcp-Session-Id", { status: 400 });
        }
        return new Response(null, { status: 202, headers: withSessionHeaders() });
      }
      if (typeof method !== "string" || typeof id !== "number") {
        return new Response("invalid JSON-RPC request", { status: 400 });
      }

      if (method === "initialize") {
        if (behavior === "hang-init") return waitForAbort(request);
        if (behavior === "json-bad") {
          return new Response("not-json", {
            status: 200,
            headers: withSessionHeaders({ "content-type": "application/json; charset=utf-8" }),
          });
        }
        if (behavior === "sse-bad-json") {
          return respondJson(message, {});
        }
        const params = isJsonObject(message["params"]) ? message["params"] : {};
        const result = {
          protocolVersion: typeof params["protocolVersion"] === "string" ? params["protocolVersion"] : "2025-06-18",
          capabilities: { tools: {} },
          serverInfo: { name: "sonar-mcp-http-fixture", version: "1.0.0" },
        };
        if (behavior === "wrong-id") {
          const wrongId = id + 1000;
          return respondJson(message, { jsonrpc: "2.0", id: wrongId, result });
        }
        return resultResponse(message, result);
      }

      if (headers["mcp-session-id"] !== sessionId) {
        return new Response("missing or invalid Mcp-Session-Id", { status: 400 });
      }

      if (method === "tools/list") {
        return resultResponse(message, { tools: TOOLS });
      }
      if (method === "tools/call") {
        const params = isJsonObject(message["params"]) ? message["params"] : {};
        const toolName = typeof params["name"] === "string" ? params["name"] : "";
        const args = isJsonObject(params["arguments"]) ? params["arguments"] : {};
        if (toolName === "hang") return waitForAbort(request);
        if (toolName === "echo") {
          return resultResponse(message, {
            content: [{ type: "text", text: `echo:${String(args["text"] ?? "")}` }],
          });
        }
        if (toolName === "add") {
          return resultResponse(message, {
            content: [{ type: "text", text: `sum:${Number(args["a"]) + Number(args["b"])}` }],
          });
        }
        if (toolName === "fail") {
          return resultResponse(message, {
            isError: true,
            content: [{ type: "text", text: "故意失败：tool failed" }],
          });
        }
        if (toolName === "rpc-error") {
          return errorResponse(message, -32000, "工具内部错误");
        }
        if (toolName === "noschema") {
          return resultResponse(message, { content: [{ type: "text", text: "noschema-ok" }] });
        }
        return errorResponse(message, -32602, `未知工具：${toolName}`);
      }

      return errorResponse(message, -32601, `未知方法：${method}`);
    },
  });

  const port = server.port;
  if (port === undefined) throw new Error("HTTP MCP fixture 未能绑定端口");
  return {
    url: `http://127.0.0.1:${port}/mcp`,
    sessionId,
    requests,
    toolCount: TOOLS.length,
    stop: () => {
      server.stop(true);
    },
  };
}
