/**
 * ticket 12：`config.json` 的 `mcp.servers` 校验单测（stdio 与 streamable HTTP 的清晰中文报错）。
 *
 * 覆盖：合法 stdio/HTTP（含 type 别名、args/env/cwd/headers 可选字段）被保留；
 * 缺字段/错类型/非法 url/未知 type/未知字段/坏嵌套都以 ConfigError(invalid-field) 中文报错；
 * 不写 mcp 配置时行为不变（config 里没有 mcp 字段）。
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ConfigError, loadConfig, parseConfigText, type McpConfig } from "@sonar/cli";

const CONFIG_PATH = "/tmp/sonar-test/config.json";

let tempRoot: string;

beforeEach(() => {
  tempRoot = mkdtempSync(join(tmpdir(), "sonar-t12-config-"));
});

afterEach(() => {
  rmSync(tempRoot, { recursive: true, force: true });
});

function base(): Record<string, unknown> {
  return {
    model: "local-chat",
    providers: { local: { protocol: "openai", baseUrl: "http://127.0.0.1:8080/v1", apiKeyEnv: "SONAR_TEST_KEY" } },
    models: { "local-chat": { provider: "local", contextWindow: 128000 } },
  };
}

function captureConfigError(raw: unknown): ConfigError {
  try {
    parseConfigText(CONFIG_PATH, JSON.stringify(raw));
  } catch (error) {
    expect(error).toBeInstanceOf(ConfigError);
    return error as ConfigError;
  }
  throw new Error("期望抛出 ConfigError，但调用没有抛出错误");
}

describe("mcp.servers 合法配置", () => {
  test("stdio（command/args/env/cwd）与 HTTP 三种 type 别名都被接受并原样保留", () => {
    const mcp: McpConfig = {
      servers: {
        node: {
          type: "stdio",
          command: "node",
          args: ["server.js", "--verbose"],
          env: { MCP_TOKEN: "secret-token-value", EMPTY: "" },
          cwd: "/tmp/mcp-work",
        },
        minimalStdio: { type: "stdio", command: "npx" },
        http1: { type: "http", url: "http://127.0.0.1:9000/mcp" },
        http2: {
          type: "streamable-http",
          url: "https://mcp.example.test/v1/mcp",
          headers: { Authorization: "Bearer top-secret", "X-Tenant": "demo" },
        },
        http3: { type: "streamableHttp", url: "http://localhost:7777/mcp" },
      },
    };
    const raw = { ...base(), mcp };
    const config = parseConfigText(CONFIG_PATH, JSON.stringify(raw));
    expect(config.mcp).toEqual(mcp);
  });

  test("mcp 存在但未写 servers → mcp 为 {}；完全不写 mcp → 结果里没有 mcp 字段", () => {
    const withoutServers = parseConfigText(CONFIG_PATH, JSON.stringify({ ...base(), mcp: {} }));
    expect(withoutServers.mcp).toEqual({});

    const emptyServers = parseConfigText(CONFIG_PATH, JSON.stringify({ ...base(), mcp: { servers: {} } }));
    expect(emptyServers.mcp).toEqual({ servers: {} });

    const noMcp = parseConfigText(CONFIG_PATH, JSON.stringify(base()));
    expect(noMcp.mcp).toBeUndefined();
    expect(Object.prototype.hasOwnProperty.call(noMcp, "mcp")).toBe(false);
  });

  test("loadConfig 从 config.json 读取合法 mcp 配置（与 parseConfigText 同一路径）", () => {
    const home = join(tempRoot, "home");
    mkdirSync(home, { recursive: true });
    const mcp: McpConfig = { servers: { docs: { type: "stdio", command: "node", args: ["docs.js"] } } };
    const raw = { ...base(), mcp };
    writeFileSync(join(home, "config.json"), JSON.stringify(raw, null, 2), "utf8");
    const config = loadConfig(home);
    expect(config.mcp).toEqual(mcp);
  });
});

describe("mcp.servers 非法配置 → 中文报错（字段 + 期望 + 实际）", () => {
  interface InvalidCase {
    name: string;
    mcp?: unknown;
    field: string;
    fragments: string[];
  }

  const cases: InvalidCase[] = [
    {
      name: "mcp 出现未知顶层字段",
      mcp: { servers: {}, extra: true },
      field: "mcp.extra",
      fragments: ['"servers"'],
    },
    {
      name: "mcp.servers 的键为空白",
      mcp: { servers: { "  ": { type: "stdio", command: "node" } } },
      field: "mcp.servers 的键",
      fragments: ["非空字符串", '"  "'],
    },
    {
      name: "server 条目不是对象",
      mcp: { servers: { docs: "node server.js" } },
      field: "mcp.servers.docs",
      fragments: ["JSON 对象", "字符串"],
    },
    {
      name: "server 缺 type",
      mcp: { servers: { docs: { command: "node", args: ["server.js"] } } },
      field: "mcp.servers.docs.type",
      fragments: ['"stdio"', '"http"', "缺失"],
    },
    {
      name: "server type 未知",
      mcp: { servers: { docs: { type: "websocket", url: "http://127.0.0.1:1/mcp" } } },
      field: "mcp.servers.docs.type",
      fragments: ['"websocket"', '"streamableHttp"'],
    },
    {
      name: "server type 类型错误",
      mcp: { servers: { docs: { type: 123, command: "node" } } },
      field: "mcp.servers.docs.type",
      fragments: ["123"],
    },
    {
      name: "stdio 缺 command",
      mcp: { servers: { docs: { type: "stdio", args: ["server.js"] } } },
      field: "mcp.servers.docs.command",
      fragments: ["非空字符串", "缺失"],
    },
    {
      name: "stdio command 为空字符串",
      mcp: { servers: { docs: { type: "stdio", command: "   " } } },
      field: "mcp.servers.docs.command",
      fragments: ["非空字符串", '"   "'],
    },
    {
      name: "stdio args 不是数组",
      mcp: { servers: { docs: { type: "stdio", command: "node", args: "--flag" } } },
      field: "mcp.servers.docs.args",
      fragments: ["字符串数组", "字符串"],
    },
    {
      name: "stdio args 元素不是字符串",
      mcp: { servers: { docs: { type: "stdio", command: "node", args: ["ok", 42] } } },
      field: "mcp.servers.docs.args[1]",
      fragments: ["字符串", "42"],
    },
    {
      name: "stdio env 不是对象",
      mcp: { servers: { docs: { type: "stdio", command: "node", env: ["A=1"] } } },
      field: "mcp.servers.docs.env",
      fragments: ["JSON 对象", "数组"],
    },
    {
      name: "stdio env 值为非字符串",
      mcp: { servers: { docs: { type: "stdio", command: "node", env: { API_KEY: 123 } } } },
      field: "mcp.servers.docs.env.API_KEY",
      fragments: ["字符串", "123"],
    },
    {
      name: "stdio env 键为空白",
      mcp: { servers: { docs: { type: "stdio", command: "node", env: { " ": "x" } } } },
      field: "mcp.servers.docs.env 的键",
      fragments: ["非空字符串"],
    },
    {
      name: "stdio cwd 不是非空字符串",
      mcp: { servers: { docs: { type: "stdio", command: "node", cwd: "" } } },
      field: "mcp.servers.docs.cwd",
      fragments: ["非空字符串", '""'],
    },
    {
      name: "stdio 出现 HTTP 才有的 url 字段",
      mcp: { servers: { docs: { type: "stdio", command: "node", url: "http://127.0.0.1:1/mcp" } } },
      field: "mcp.servers.docs.url",
      fragments: ["stdio", "command", "args"],
    },
    {
      name: "HTTP 缺 url",
      mcp: { servers: { api: { type: "http" } } },
      field: "mcp.servers.api.url",
      fragments: ["非空字符串", "缺失"],
    },
    {
      name: "HTTP url 不是合法 URL",
      mcp: { servers: { api: { type: "http", url: "not a url" } } },
      field: "mcp.servers.api.url",
      fragments: ["http(s) URL", '"not a url"'],
    },
    {
      name: "HTTP url 协议不是 http(s)",
      mcp: { servers: { api: { type: "streamable-http", url: "ftp://127.0.0.1/mcp" } } },
      field: "mcp.servers.api.url",
      fragments: ["http(s) URL", '"ftp://127.0.0.1/mcp"'],
    },
    {
      name: "HTTP headers 不是对象",
      mcp: { servers: { api: { type: "http", url: "http://127.0.0.1:1/mcp", headers: "Authorization: x" } } },
      field: "mcp.servers.api.headers",
      fragments: ["JSON 对象", "字符串"],
    },
    {
      name: "HTTP headers 值为非字符串",
      mcp: {
        servers: {
          api: { type: "streamableHttp", url: "http://127.0.0.1:1/mcp", headers: { "X-Count": 2 } },
        },
      },
      field: "mcp.servers.api.headers.X-Count",
      fragments: ["字符串", "2"],
    },
    {
      name: "HTTP 出现 stdio 才有的 command 字段",
      mcp: { servers: { api: { type: "http", url: "http://127.0.0.1:1/mcp", command: "node" } } },
      field: "mcp.servers.api.command",
      fragments: ["HTTP", "url", "headers"],
    },
    {
      name: "server 名含特殊字符时字段路径可读",
      mcp: { servers: { "my server": { type: "stdio" } } },
      field: 'mcp.servers["my server"].command',
      fragments: ["非空字符串", "缺失"],
    },
  ];

  for (const item of cases) {
    test(`${item.name} → 字段 ${item.field} 中文报错`, () => {
      const raw = { ...base(), mcp: item.mcp };
      const error = captureConfigError(raw);
      expect(error.kind).toBe("invalid-field");
      expect(error.path).toBe(CONFIG_PATH);
      expect(error.field).toBe(item.field);
      expect(error.message).toContain(CONFIG_PATH);
      expect(error.message).toContain(`字段 ${item.field} 无效`);
      expect(error.message).toContain("期望");
      expect(error.message).toContain("实际为");
      for (const fragment of item.fragments) {
        expect(error.message).toContain(fragment);
      }
    });
  }
});
