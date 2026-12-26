import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import {
  ConfigError,
  loadConfig,
  loadConfigFromEnv,
  parseConfigText,
  resolveSonarHome,
  sonarPaths,
} from "@sonar/cli";

function baseConfig(): Record<string, unknown> {
  return {
    model: "local-chat",
    providers: {
      local: {
        protocol: "openai",
        baseUrl: "http://127.0.0.1:8080/v1",
        apiKeyEnv: "SONAR_TEST_KEY",
      },
      claude: {
        protocol: "anthropic",
        baseUrl: "https://api.anthropic.example/v1",
        apiKey: "dummy-test-key",
      },
    },
    models: {
      "local-chat": { provider: "local", contextWindow: 128000 },
      "claude-sonnet": { provider: "claude" },
    },
  };
}

let tempRoot: string;

beforeEach(() => {
  tempRoot = mkdtempSync(join(tmpdir(), "sonar-config-test-"));
});

afterEach(() => {
  rmSync(tempRoot, { recursive: true, force: true });
});

function writeConfigFile(home: string, content: string): string {
  mkdirSync(home, { recursive: true });
  const filePath = join(home, "config.json");
  writeFileSync(filePath, content, "utf8");
  // baseConfig() 含明文 apiKey：凭据文件按 0600 写入（权限过宽的拒绝行为见 ticket15 测试）。
  chmodSync(filePath, 0o600);
  return filePath;
}

function captureConfigError(action: () => unknown): ConfigError {
  try {
    action();
  } catch (error) {
    expect(error).toBeInstanceOf(ConfigError);
    return error as ConfigError;
  }
  throw new Error("期望抛出 ConfigError，但调用没有抛出错误");
}

describe("SONAR_HOME 与路径解析", () => {
  test("SONAR_HOME 覆盖默认 ~/.sonar", () => {
    const custom = join(tempRoot, "custom-home");
    expect(resolveSonarHome({ SONAR_HOME: custom })).toBe(custom);
    expect(resolveSonarHome({ SONAR_HOME: `  ${custom}  ` })).toBe(custom);
  });

  test("未设置或空白 SONAR_HOME 时回退默认 ~/.sonar", () => {
    expect(resolveSonarHome({})).toBe(join(homedir(), ".sonar"));
    expect(resolveSonarHome({ SONAR_HOME: "   " })).toBe(join(homedir(), ".sonar"));
  });

  test("sonarPaths 推导配置、SYSTEM 与数据目录", () => {
    const home = join(tempRoot, "env-home");
    const paths = sonarPaths({ SONAR_HOME: home });
    expect(paths.home).toBe(home);
    expect(paths.configFile).toBe(join(home, "config.json"));
    expect(paths.systemFile).toBe(join(home, "SYSTEM.md"));
    expect(paths.dataDir).toBe(join(home, "data"));
  });
});

describe("合法配置加载", () => {
  test("完整配置按原样读取，缺省 permissions 补为 full-access", () => {
    const home = join(tempRoot, "home");
    const raw = baseConfig();
    writeConfigFile(home, JSON.stringify(raw, null, 2));

    const config = loadConfig(home);
    expect(config.permissions).toBe("full-access");
    expect(config.model).toBe("local-chat");
    expect(config.providers).toEqual({
      local: {
        protocol: "openai",
        baseUrl: "http://127.0.0.1:8080/v1",
        apiKeyEnv: "SONAR_TEST_KEY",
      },
      claude: {
        protocol: "anthropic",
        baseUrl: "https://api.anthropic.example/v1",
        apiKey: "dummy-test-key",
      },
    });
    expect(config.models).toEqual({
      "local-chat": { provider: "local", contextWindow: 128000 },
      "claude-sonnet": { provider: "claude" },
    });
  });

  test("显式 permissions=ask 与合法 mcp.servers（stdio + HTTP）被保留", () => {
    const home = join(tempRoot, "home");
    const raw = {
      ...baseConfig(),
      permissions: "ask",
      mcp: {
        servers: {
          docs: { type: "stdio" as const, command: "npx", args: ["-y", "docs-mcp"] },
          web: {
            type: "streamableHttp" as const,
            url: "http://127.0.0.1:9000/mcp",
            headers: { Authorization: "Bearer dummy-header-value" },
          },
        },
      },
    };
    writeConfigFile(home, JSON.stringify(raw));

    const config = loadConfig(home);
    expect(config.permissions).toBe("ask");
    expect(config.mcp).toEqual(raw.mcp);
  });

  test("最小合法配置（providers/models 为空对象、未指定 model）", () => {
    const home = join(tempRoot, "home");
    writeConfigFile(home, JSON.stringify({ providers: {}, models: {} }));

    const config = loadConfig(home);
    expect(config).toEqual({ providers: {}, models: {}, permissions: "full-access" });
    expect(config.model).toBeUndefined();
  });

  test("providers / models 可省略：只写 permissions 也能加载", () => {
    const home = join(tempRoot, "home");
    writeConfigFile(home, JSON.stringify({ permissions: "ask" }));

    const config = loadConfig(home);
    expect(config.permissions).toBe("ask");
    expect(config.providers).toEqual({});
    expect(config.models).toEqual({});
    expect(config.model).toBeUndefined();
  });

  test("空对象配置全部取缺省值（providers/models={}、permissions=full-access）", () => {
    const config = parseConfigText("/tmp/sonar-test/config.json", "{}");
    expect(config.permissions).toBe("full-access");
    expect(config.providers).toEqual({});
    expect(config.models).toEqual({});
    expect(config.model).toBeUndefined();
  });

  test("只写 providers、省略 models 与 model 也能加载", () => {
    const home = join(tempRoot, "home");
    const raw = {
      providers: {
        local: { protocol: "openai" as const, baseUrl: "http://127.0.0.1:8080/v1" },
      },
    };
    writeConfigFile(home, JSON.stringify(raw));

    const config = loadConfig(home);
    expect(config.providers).toEqual(raw.providers);
    expect(config.models).toEqual({});
    expect(config.permissions).toBe("full-access");
  });

  test("loadConfigFromEnv 读取 SONAR_HOME 下的配置", () => {
    const home = join(tempRoot, "env-config-home");
    writeConfigFile(home, JSON.stringify({ providers: {}, models: {} }));

    const config = loadConfigFromEnv({ SONAR_HOME: home });
    expect(config.permissions).toBe("full-access");
  });

  test("未知的额外字段不阻塞加载（向前兼容）", () => {
    const raw = { ...baseConfig(), futureField: { anything: true } };
    const config = parseConfigText("/tmp/sonar-test/config.json", JSON.stringify(raw));
    expect(config.model).toBe("local-chat");
  });

  test("容忍 UTF-8 BOM 前缀", () => {
    const text = `\uFEFF${JSON.stringify({ providers: {}, models: {} })}`;
    const config = parseConfigText("/tmp/sonar-test/config.json", text);
    expect(config.permissions).toBe("full-access");
  });
});

describe("配置文件缺失与非法 JSON", () => {
  test("缺失配置文件：中文报错含路径与创建期望", () => {
    const home = join(tempRoot, "no-such-home");
    const expectedPath = join(home, "config.json");

    const error = captureConfigError(() => loadConfig(home));
    expect(error.kind).toBe("missing");
    expect(error.path).toBe(expectedPath);
    expect(error.message).toContain("未找到配置文件");
    expect(error.message).toContain(expectedPath);
    expect(error.message).toContain("providers");
    expect(error.message).toContain("models");
  });

  test("非法 JSON：中文报错含路径与解析错误", () => {
    const home = join(tempRoot, "bad-json-home");
    const filePath = writeConfigFile(home, '{ "providers": ');

    const error = captureConfigError(() => loadConfig(home));
    expect(error.kind).toBe("invalid-json");
    expect(error.path).toBe(filePath);
    expect(error.message).toContain("不是合法的 JSON");
    expect(error.message).toContain(filePath);
  });

  test("空配置文件按非法 JSON 报错", () => {
    const error = captureConfigError(() => parseConfigText("/tmp/sonar-test/config.json", ""));
    expect(error.kind).toBe("invalid-json");
    expect(error.message).toContain("不是合法的 JSON");
  });
});

describe("字段校验", () => {
  interface InvalidFieldCase {
    name: string;
    raw: unknown;
    field: string;
    fragments: string[];
  }

  const openaiProvider = {
    protocol: "openai",
    baseUrl: "http://127.0.0.1:8080/v1",
  };

  const cases: InvalidFieldCase[] = [
    {
      name: "根不是 JSON 对象",
      raw: [],
      field: "(根)",
      fragments: ["JSON 对象", "数组"],
    },
    {
      name: "providers 为 null",
      raw: { providers: null },
      field: "providers",
      fragments: ["null", "JSON 对象"],
    },
    {
      name: "providers 是数组",
      raw: { providers: [], models: {} },
      field: "providers",
      fragments: ["数组", "JSON 对象"],
    },
    {
      name: "provider 值不是对象",
      raw: { providers: { local: "http://127.0.0.1:8080/v1" }, models: {} },
      field: "providers.local",
      fragments: ["JSON 对象", '"http://127.0.0.1:8080/v1"'],
    },
    {
      name: "provider.protocol 取值非法",
      raw: {
        providers: { local: { protocol: "grpc", baseUrl: "http://127.0.0.1:8080/v1" } },
        models: {},
      },
      field: "providers.local.protocol",
      fragments: ['"openai"', '"anthropic"', '"grpc"'],
    },
    {
      name: "provider.protocol 缺失",
      raw: { providers: { local: { baseUrl: "http://127.0.0.1:8080/v1" } }, models: {} },
      field: "providers.local.protocol",
      fragments: ["缺失", '"openai"', '"anthropic"'],
    },
    {
      name: "provider.baseUrl 缺失",
      raw: { providers: { local: { protocol: "openai" } }, models: {} },
      field: "providers.local.baseUrl",
      fragments: ["缺失", "非空字符串"],
    },
    {
      name: "provider.baseUrl 不是合法 URL",
      raw: {
        providers: { local: { protocol: "openai", baseUrl: "not a url" } },
        models: {},
      },
      field: "providers.local.baseUrl",
      fragments: ["http(s) URL", '"not a url"'],
    },
    {
      name: "provider.baseUrl 不是 http(s)",
      raw: {
        providers: { local: { protocol: "openai", baseUrl: "ftp://example.com/v1" } },
        models: {},
      },
      field: "providers.local.baseUrl",
      fragments: ["http(s) URL", '"ftp://example.com/v1"'],
    },
    {
      name: "provider.apiKey 类型错误",
      raw: {
        providers: { local: { protocol: "openai", baseUrl: "http://127.0.0.1:8080/v1", apiKey: 123 } },
        models: {},
      },
      field: "providers.local.apiKey",
      fragments: ["非空字符串", "123"],
    },
    {
      name: "provider.apiKeyEnv 为空白",
      raw: {
        providers: {
          local: { protocol: "openai", baseUrl: "http://127.0.0.1:8080/v1", apiKeyEnv: "   " },
        },
        models: {},
      },
      field: "providers.local.apiKeyEnv",
      fragments: ["非空字符串", '"   "'],
    },
    {
      name: "models 为字符串",
      raw: { models: "none" },
      field: "models",
      fragments: ['"none"', "JSON 对象"],
    },
    {
      name: "models 是数组",
      raw: { providers: { local: openaiProvider }, models: [] },
      field: "models",
      fragments: ["数组", "JSON 对象"],
    },
    {
      name: "model 配置不是对象",
      raw: { providers: { local: openaiProvider }, models: { "local-chat": "local" } },
      field: "models.local-chat",
      fragments: ["JSON 对象", '"local"'],
    },
    {
      name: "model.provider 缺失",
      raw: { providers: { local: openaiProvider }, models: { "local-chat": {} } },
      field: "models.local-chat.provider",
      fragments: ["缺失", "providers 中已定义"],
    },
    {
      name: "model.provider 指向未定义的 provider",
      raw: {
        providers: { local: openaiProvider },
        models: { "local-chat": { provider: "ghost" } },
      },
      field: "models.local-chat.provider",
      fragments: ['"ghost"', "已定义", '"local"'],
    },
    {
      name: "model.contextWindow 为 0",
      raw: {
        providers: { local: openaiProvider },
        models: { "local-chat": { provider: "local", contextWindow: 0 } },
      },
      field: "models.local-chat.contextWindow",
      fragments: ["正整数", "0"],
    },
    {
      name: "model.contextWindow 为小数",
      raw: {
        providers: { local: openaiProvider },
        models: { "local-chat": { provider: "local", contextWindow: 1.5 } },
      },
      field: "models.local-chat.contextWindow",
      fragments: ["正整数", "1.5"],
    },
    {
      name: "model.contextWindow 为字符串",
      raw: {
        providers: { local: openaiProvider },
        models: { "local-chat": { provider: "local", contextWindow: "128000" } },
      },
      field: "models.local-chat.contextWindow",
      fragments: ["正整数", '"128000"'],
    },
    {
      name: "permissions 取值非法",
      raw: { ...baseConfig(), permissions: "yolo" },
      field: "permissions",
      fragments: ['"full-access"', '"ask"', '"yolo"'],
    },
    {
      name: "顶层 model 不是字符串",
      raw: { ...baseConfig(), model: 42 },
      field: "model",
      fragments: ["非空字符串", "42"],
    },
    {
      name: "顶层 model 指向未定义模型",
      raw: { ...baseConfig(), model: "ghost-model" },
      field: "model",
      fragments: ['"ghost-model"', "已定义", '"local-chat"'],
    },
    {
      name: "顶层 model 在 models 缺省时指向未定义模型",
      raw: { model: "ghost-model" },
      field: "model",
      fragments: ['"ghost-model"', "（models 为空）"],
    },
    {
      name: "mcp 不是对象",
      raw: { ...baseConfig(), mcp: [] },
      field: "mcp",
      fragments: ["JSON 对象", "数组"],
    },
    {
      name: "mcp.servers 不是对象",
      raw: { ...baseConfig(), mcp: { servers: [] } },
      field: "mcp.servers",
      fragments: ["JSON 对象", "数组"],
    },
  ];

  for (const testCase of cases) {
    test(`${testCase.name} → 字段 ${testCase.field} 中文报错`, () => {
      const filePath = "/tmp/sonar-test/config.json";
      const error = captureConfigError(() => parseConfigText(filePath, JSON.stringify(testCase.raw)));

      expect(error.kind).toBe("invalid-field");
      expect(error.path).toBe(filePath);
      expect(error.field).toBe(testCase.field);
      expect(error.message).toContain(filePath);
      expect(error.message).toContain(`字段 ${testCase.field} 无效`);
      expect(error.message).toContain("期望");
      expect(error.message).toContain("实际为");
      for (const fragment of testCase.fragments) {
        expect(error.message).toContain(fragment);
      }
    });
  }
});
