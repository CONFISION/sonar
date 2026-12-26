/**
 * 配置加载与校验（纯函数，便于测试）。
 *
 * 配置文件位置：$SONAR_HOME/config.json（默认 ~/.sonar/config.json）。
 * 数据零暗门：配置全部来自这个明文 JSON 文件，不自动联网拉取、不检查版本。
 */
import { chmodSync, readFileSync, statSync } from "node:fs";
import { join, resolve } from "node:path";
import {
  MCP_SERVER_TYPES,
  resolveSonarHome as resolveSonarHomeFromCore,
  type McpHttpServerConfig,
  type McpServerConfig,
  type McpStdioServerConfig,
} from "@sonar/core";

export type Env = Record<string, string | undefined>;

/** 模型接入协议（校验与错误文案的唯一来源）。 */
export const PROVIDER_PROTOCOLS = ["openai", "anthropic"] as const;
export type ProviderProtocol = (typeof PROVIDER_PROTOCOLS)[number];

/**
 * 当前版本可实际驱动的协议集合（OpenAI 兼容 chat completions 与 Anthropic Messages）。
 * 与 PROVIDER_PROTOCOLS 同源，避免两处真值漂移；将来若有协议只进配置词表、暂未实现驱动，
 * 再把它收窄成 PROVIDER_PROTOCOLS 的子集。
 */
export const SUPPORTED_PROVIDER_PROTOCOLS: readonly ProviderProtocol[] = PROVIDER_PROTOCOLS;

/** 权限模式：full-access（默认，直接执行）或 ask（工具执行前询问）。 */
export const PERMISSION_MODES = ["full-access", "ask"] as const;
export type PermissionMode = (typeof PERMISSION_MODES)[number];

export const DEFAULT_PERMISSIONS: PermissionMode = "full-access";

export interface ProviderConfig {
  protocol: ProviderProtocol;
  baseUrl: string;
  /** 明文凭据（可选；与 apiKeyEnv 二选一即可）。 */
  apiKey?: string;
  /** 从环境变量读取凭据的变量名（可选）。 */
  apiKeyEnv?: string;
}

export interface ModelConfig {
  /** 该模型使用的 provider 名（必须在 providers 中已定义）。 */
  provider: string;
  /** 上下文窗口（token 数），可选。 */
  contextWindow?: number;
}

export interface McpConfig {
  /** 键为 MCP 服务器名；值为 stdio 或 streamable HTTP 服务器配置（见 validateMcpServer）。 */
  servers?: Record<string, McpServerConfig>;
}

/** config.json 的字段结构（见 spec Implementation Decisions）。 */
export interface SonarConfig {
  /** 默认模型 id（必须在 models 中已定义）。 */
  model?: string;
  /** 可选；缺省视为空对象 {}。 */
  providers?: Record<string, ProviderConfig>;
  /** 可选；缺省视为空对象 {}。 */
  models?: Record<string, ModelConfig>;
  /** 缺省为 full-access。 */
  permissions?: PermissionMode;
  mcp?: McpConfig;
}

/** 校验并补齐默认值后的配置：providers/models 恒为对象，permissions 恒有值。 */
export type ResolvedSonarConfig = SonarConfig & {
  providers: Record<string, ProviderConfig>;
  models: Record<string, ModelConfig>;
  permissions: PermissionMode;
};

export type ConfigErrorKind =
  | "missing"
  | "unreadable"
  | "invalid-json"
  | "invalid-field"
  | "insecure-permissions";

/** 配置相关错误：消息均为中文，包含文件路径、字段名与期望。 */
export class ConfigError extends Error {
  readonly kind: ConfigErrorKind;
  readonly path: string;
  readonly field?: string;

  constructor(kind: ConfigErrorKind, filePath: string, message: string, field?: string) {
    super(message);
    this.name = "ConfigError";
    this.kind = kind;
    this.path = filePath;
    if (field !== undefined) this.field = field;
  }
}

export interface SonarPaths {
  /** $SONAR_HOME（默认 ~/.sonar）。 */
  home: string;
  configFile: string;
  systemFile: string;
  dataDir: string;
}

/** 解析声呐配置目录：SONAR_HOME 可覆盖，默认 ~/.sonar（实现收敛在 core，避免多处各拼一遍）。 */
export function resolveSonarHome(env: Env = process.env): string {
  return resolveSonarHomeFromCore(env);
}

/** 由配置目录推导各路径。 */
export function sonarPathsFromHome(sonarHome: string): SonarPaths {
  const home = resolve(sonarHome);
  return {
    home,
    configFile: join(home, "config.json"),
    systemFile: join(home, "SYSTEM.md"),
    dataDir: join(home, "data"),
  };
}

/** 由环境变量推导各路径（SONAR_HOME 可覆盖）。 */
export function sonarPaths(env: Env = process.env): SonarPaths {
  return sonarPathsFromHome(resolveSonarHome(env));
}

type JsonObject = Record<string, unknown>;

function isPlainObject(value: unknown): value is JsonObject {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function describeActual(value: unknown): string {
  if (value === undefined) return "缺失";
  if (value === null) return "null";
  if (Array.isArray(value)) return `数组 ${JSON.stringify(value)}`;
  if (typeof value === "string") return `字符串 ${JSON.stringify(value)}`;
  if (typeof value === "number" || typeof value === "boolean") return `值 ${JSON.stringify(value)}`;
  return "JSON 对象";
}

function errorDetail(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function childField(base: string, key: string): string {
  if (/^[A-Za-z0-9_$-]+$/.test(key)) return base ? `${base}.${key}` : key;
  return `${base}[${JSON.stringify(key)}]`;
}

function fieldError(filePath: string, field: string, expected: string, actual: unknown): never {
  throw new ConfigError(
    "invalid-field",
    filePath,
    `配置文件字段有误：${filePath}\n字段 ${field} 无效：期望${expected}，实际为 ${describeActual(actual)}。`,
    field,
  );
}

function requireNonEmptyString(filePath: string, field: string, value: unknown, expected: string): string {
  if (typeof value !== "string" || value.trim().length === 0) {
    fieldError(filePath, field, expected, value);
  }
  return value;
}

function parseHttpUrl(value: string): URL | undefined {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return undefined;
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") return undefined;
  return url;
}

function isProviderProtocol(value: unknown): value is ProviderProtocol {
  return PROVIDER_PROTOCOLS.some((protocol) => protocol === value);
}

function isPermissionMode(value: unknown): value is PermissionMode {
  return PERMISSION_MODES.some((mode) => mode === value);
}

function formatChoices(values: readonly string[]): string {
  return values.map((value) => JSON.stringify(value)).join(" 或 ");
}

function formatDefinedNames(names: readonly string[], emptyLabel: string): string {
  return names.length > 0 ? names.map((name) => JSON.stringify(name)).join("、") : emptyLabel;
}

function validateProvider(filePath: string, name: string, raw: unknown): ProviderConfig {
  const base = childField("providers", name);
  if (!isPlainObject(raw)) {
    fieldError(filePath, base, "为 JSON 对象（形如 { protocol, baseUrl, apiKey?, apiKeyEnv? }）", raw);
  }

  const protocolField = childField(base, "protocol");
  const protocol = raw["protocol"];
  if (!isProviderProtocol(protocol)) {
    fieldError(filePath, protocolField, `为 ${formatChoices(PROVIDER_PROTOCOLS)}`, protocol);
  }

  const baseUrlField = childField(base, "baseUrl");
  const baseUrl = requireNonEmptyString(
    filePath,
    baseUrlField,
    raw["baseUrl"],
    '为非空字符串（provider 的 HTTP 端点地址，例如 "http://127.0.0.1:8080/v1"）',
  );
  if (parseHttpUrl(baseUrl) === undefined) {
    fieldError(filePath, baseUrlField, '为有效的 http(s) URL，例如 "http://127.0.0.1:8080/v1"', baseUrl);
  }

  const provider: ProviderConfig = { protocol, baseUrl };

  const apiKey = raw["apiKey"];
  if (apiKey !== undefined) {
    provider.apiKey = requireNonEmptyString(
      filePath,
      childField(base, "apiKey"),
      apiKey,
      "为非空字符串（明文凭据；也可改用 apiKeyEnv 引用环境变量）",
    );
  }

  const apiKeyEnv = raw["apiKeyEnv"];
  if (apiKeyEnv !== undefined) {
    provider.apiKeyEnv = requireNonEmptyString(
      filePath,
      childField(base, "apiKeyEnv"),
      apiKeyEnv,
      "为非空字符串（保存凭据的环境变量名，例如 \"OPENAI_API_KEY\"）",
    );
  }

  return provider;
}

function validateModel(
  filePath: string,
  id: string,
  raw: unknown,
  providerNames: readonly string[],
): ModelConfig {
  const base = childField("models", id);
  if (!isPlainObject(raw)) {
    fieldError(filePath, base, "为 JSON 对象（形如 { provider, contextWindow? }）", raw);
  }

  const providerField = childField(base, "provider");
  const providerValue = raw["provider"];
  if (typeof providerValue !== "string" || providerValue.trim().length === 0) {
    fieldError(filePath, providerField, "为非空字符串（providers 中已定义的 provider 名）", providerValue);
  }
  if (!providerNames.includes(providerValue)) {
    fieldError(
      filePath,
      providerField,
      `为 providers 中已定义的 provider 名（已定义：${formatDefinedNames(providerNames, "（providers 为空）")}）`,
      providerValue,
    );
  }

  const model: ModelConfig = { provider: providerValue };

  const contextWindow = raw["contextWindow"];
  if (contextWindow !== undefined) {
    if (typeof contextWindow !== "number" || !Number.isInteger(contextWindow) || contextWindow <= 0) {
      fieldError(filePath, childField(base, "contextWindow"), "为正整数（token 数）", contextWindow);
    }
    model.contextWindow = contextWindow;
  }

  return model;
}

/**
 * 校验 providers / models 这类「名字 → 条目」映射。
 * 字段缺省（undefined）视为空对象 {}；出现但类型不对仍按字段错误报错。
 */
function validateNamedEntries<T>(
  filePath: string,
  mapName: "providers" | "models",
  rawMap: unknown,
  expected: string,
  keyExpected: string,
  validateEntry: (name: string, rawEntry: unknown) => T,
): Record<string, T> {
  if (rawMap === undefined) return {};
  if (!isPlainObject(rawMap)) {
    fieldError(filePath, mapName, expected, rawMap);
  }

  const entries: Record<string, T> = {};
  for (const [name, rawEntry] of Object.entries(rawMap)) {
    if (name.trim().length === 0) {
      fieldError(filePath, `${mapName} 的键`, keyExpected, name);
    }
    entries[name] = validateEntry(name, rawEntry);
  }
  return entries;
}

const MCP_SERVER_TYPE_CHOICES = formatChoices(MCP_SERVER_TYPES);
const MCP_STDIO_FIELDS = ["type", "command", "args", "env", "cwd"] as const;
const MCP_HTTP_FIELDS = ["type", "url", "headers"] as const;

function rejectUnknownFields(
  filePath: string,
  base: string,
  raw: JsonObject,
  allowed: readonly string[],
  expected: string,
): void {
  for (const key of Object.keys(raw)) {
    if (allowed.includes(key)) continue;
    fieldError(filePath, childField(base, key), expected, raw[key]);
  }
}

function isHttpMcpType(value: unknown): value is McpHttpServerConfig["type"] {
  return value === "http" || value === "streamable-http" || value === "streamableHttp";
}

function validateMcpStdioServer(filePath: string, base: string, raw: JsonObject): McpStdioServerConfig {
  rejectUnknownFields(
    filePath,
    base,
    raw,
    MCP_STDIO_FIELDS,
    `为 stdio 服务器支持的字段（${MCP_STDIO_FIELDS.join("、")}）；请检查拼写`,
  );

  const commandField = childField(base, "command");
  const command = requireNonEmptyString(
    filePath,
    commandField,
    raw["command"],
    '为非空字符串（要启动的 MCP 服务器命令，例如 "node" 或 "npx"）',
  );

  const server: McpStdioServerConfig = { type: "stdio", command };

  const rawArgs = raw["args"];
  if (rawArgs !== undefined) {
    const argsField = childField(base, "args");
    if (!Array.isArray(rawArgs)) {
      fieldError(filePath, argsField, "为字符串数组（命令行参数，可省略）", rawArgs);
    }
    const args: string[] = [];
    rawArgs.forEach((item, index) => {
      if (typeof item !== "string") {
        fieldError(filePath, `${argsField}[${index}]`, "为字符串（命令行参数）", item);
      }
      args.push(item);
    });
    server.args = args;
  }

  const rawEnv = raw["env"];
  if (rawEnv !== undefined) {
    const envField = childField(base, "env");
    if (!isPlainObject(rawEnv)) {
      fieldError(filePath, envField, "为 JSON 对象（环境变量名 → 字符串值，可省略）", rawEnv);
    }
    const env: Record<string, string> = {};
    for (const [key, value] of Object.entries(rawEnv)) {
      if (key.trim().length === 0) {
        fieldError(filePath, `${envField} 的键`, "为非空字符串（环境变量名）", key);
      }
      if (typeof value !== "string") {
        fieldError(filePath, childField(envField, key), "为字符串（环境变量值）", value);
      }
      env[key] = value;
    }
    server.env = env;
  }

  const rawCwd = raw["cwd"];
  if (rawCwd !== undefined) {
    server.cwd = requireNonEmptyString(
      filePath,
      childField(base, "cwd"),
      rawCwd,
      "为非空字符串（stdio 子进程工作目录，可省略；缺省用当前工作目录）",
    );
  }

  return server;
}

function validateMcpHttpServer(
  filePath: string,
  base: string,
  raw: JsonObject,
  type: McpHttpServerConfig["type"],
): McpHttpServerConfig {
  rejectUnknownFields(
    filePath,
    base,
    raw,
    MCP_HTTP_FIELDS,
    `为 HTTP 服务器支持的字段（${MCP_HTTP_FIELDS.join("、")}）；请检查拼写`,
  );

  const urlField = childField(base, "url");
  const url = requireNonEmptyString(
    filePath,
    urlField,
    raw["url"],
    '为非空字符串（streamable HTTP MCP 服务器端点地址，例如 "http://127.0.0.1:8080/mcp"）',
  );
  if (parseHttpUrl(url) === undefined) {
    fieldError(filePath, urlField, '为有效的 http(s) URL，例如 "http://127.0.0.1:8080/mcp"', url);
  }

  const server: McpHttpServerConfig = { type, url };

  const rawHeaders = raw["headers"];
  if (rawHeaders !== undefined) {
    const headersField = childField(base, "headers");
    if (!isPlainObject(rawHeaders)) {
      fieldError(filePath, headersField, "为 JSON 对象（HTTP 请求头名 → 字符串值，可省略）", rawHeaders);
    }
    const headers: Record<string, string> = {};
    for (const [key, value] of Object.entries(rawHeaders)) {
      if (key.trim().length === 0) {
        fieldError(filePath, `${headersField} 的键`, "为非空字符串（HTTP 请求头名）", key);
      }
      if (typeof value !== "string") {
        fieldError(filePath, childField(headersField, key), "为字符串（HTTP 请求头值）", value);
      }
      headers[key] = value;
    }
    server.headers = headers;
  }

  return server;
}

function validateMcpServer(filePath: string, name: string, raw: unknown): McpServerConfig {
  const base = childField("mcp.servers", name);
  if (!isPlainObject(raw)) {
    fieldError(
      filePath,
      base,
      '为 JSON 对象（stdio 形如 { "type": "stdio", "command": "node", "args": [...] }；HTTP 形如 { "type": "http", "url": "http://..." }）',
      raw,
    );
  }

  const rawType = raw["type"];
  if (rawType !== "stdio" && !isHttpMcpType(rawType)) {
    fieldError(
      filePath,
      childField(base, "type"),
      `为 ${MCP_SERVER_TYPE_CHOICES}（必填；stdio 服务器需配 command，HTTP 服务器需配 url）`,
      rawType,
    );
  }

  if (rawType === "stdio") return validateMcpStdioServer(filePath, base, raw);
  return validateMcpHttpServer(filePath, base, raw, rawType);
}

/**
 * 校验配置对象，返回补齐默认值（permissions）后的配置。
 * 失败时抛出 ConfigError（中文消息，含文件路径、字段、期望与实得值）。
 */
export function validateConfig(raw: unknown, filePath: string): ResolvedSonarConfig {
  if (!isPlainObject(raw)) {
    fieldError(filePath, "(根)", '为 JSON 对象（形如 { "providers": {...}, "models": {...} }）', raw);
  }

  let model: string | undefined;
  if (raw["model"] !== undefined) {
    model = requireNonEmptyString(filePath, "model", raw["model"], "为非空字符串（models 中的模型 id）");
  }

  const providers = validateNamedEntries(
    filePath,
    "providers",
    raw["providers"],
    "为 JSON 对象（可选，缺省视为 {}；键为 provider 名，值为 { protocol, baseUrl, apiKey?, apiKeyEnv? }）",
    "为非空字符串（provider 名）",
    (name, rawProvider) => validateProvider(filePath, name, rawProvider),
  );

  const providerNames = Object.keys(providers);
  const models = validateNamedEntries(
    filePath,
    "models",
    raw["models"],
    "为 JSON 对象（可选，缺省视为 {}；键为模型 id，值为 { provider, contextWindow? }）",
    "为非空字符串（模型 id）",
    (id, rawModel) => validateModel(filePath, id, rawModel, providerNames),
  );

  if (model !== undefined && !Object.prototype.hasOwnProperty.call(models, model)) {
    fieldError(
      filePath,
      "model",
      `为 models 中已定义的模型 id（已定义：${formatDefinedNames(Object.keys(models), "（models 为空）")}）`,
      model,
    );
  }

  let permissions: PermissionMode = DEFAULT_PERMISSIONS;
  const rawPermissions = raw["permissions"];
  if (rawPermissions !== undefined) {
    if (!isPermissionMode(rawPermissions)) {
      fieldError(
        filePath,
        "permissions",
        `为 ${formatChoices(PERMISSION_MODES)}（缺省为 ${JSON.stringify(DEFAULT_PERMISSIONS)}）`,
        rawPermissions,
      );
    }
    permissions = rawPermissions;
  }

  let mcp: McpConfig | undefined;
  const rawMcp = raw["mcp"];
  if (rawMcp !== undefined) {
    if (!isPlainObject(rawMcp)) {
      fieldError(filePath, "mcp", '为 JSON 对象（形如 { "servers": { ... } }）', rawMcp);
    }
    for (const key of Object.keys(rawMcp)) {
      if (key === "servers") continue;
      fieldError(filePath, childField("mcp", key), '为受支持的字段（目前仅支持 "servers"）', rawMcp[key]);
    }
    mcp = {};
    const rawServers = rawMcp["servers"];
    if (rawServers !== undefined) {
      if (!isPlainObject(rawServers)) {
        fieldError(
          filePath,
          "mcp.servers",
          '为 JSON 对象（键为 MCP 服务器名，值为 stdio 或 streamable HTTP 服务器配置）',
          rawServers,
        );
      }
      const servers: Record<string, McpServerConfig> = {};
      for (const [name, rawServer] of Object.entries(rawServers)) {
        if (name.trim().length === 0) {
          fieldError(filePath, "mcp.servers 的键", "为非空字符串（MCP 服务器名）", name);
        }
        servers[name] = validateMcpServer(filePath, name, rawServer);
      }
      mcp.servers = servers;
    }
  }

  const config: ResolvedSonarConfig = { providers, models, permissions };
  if (model !== undefined) config.model = model;
  if (mcp !== undefined) config.mcp = mcp;
  return config;
}

/** 解析配置文本（纯函数）：非法 JSON → invalid-json；字段错误 → invalid-field。 */
export function parseConfigText(filePath: string, text: string): ResolvedSonarConfig {
  return validateConfig(parseConfigJson(filePath, text), filePath);
}

/** 明文凭据文件要求的权限位：仅属主可读写（0600）。 */
export const CREDENTIAL_FILE_MODE = 0o600;
/** 要求权限的八进制文本表示（用于报错与文档）。 */
export const CREDENTIAL_FILE_MODE_TEXT = "0600";

/** 把 stat.mode 格式化成 0644 这样的四位八进制文本（仅低 9 位）。 */
export function formatFileMode(mode: number): string {
  return (mode & 0o777).toString(8).padStart(4, "0");
}

/** 权限判定需要的文件元信息（便于单测注入）。 */
export interface FileStatLike {
  mode: number;
  uid?: number;
}

export type CredentialPermissionVerdict =
  | { safe: true }
  | { safe: false; issue: "group-or-other"; actualMode: string }
  | { safe: false; issue: "owner"; actualMode: string; uid: number; euid: number };

export interface CredentialPermissionOptions {
  /** 覆盖平台判定（单测模拟 Windows）；默认真实 process.platform。 */
  platform?: NodeJS.Platform;
  /** 覆盖当前用户 UID（单测模拟属主不一致）；默认真实 euid。 */
  euid?: number;
}

function currentEuid(options: CredentialPermissionOptions): number | undefined {
  if (options.euid !== undefined) return options.euid;
  return typeof process.geteuid === "function" ? process.geteuid() : undefined;
}

/**
 * 判断含明文 apiKey 的凭据文件权限是否安全：
 * - POSIX：group/other 任意权限位（mode & 0o077）非零 → 不安全；属主不是当前用户 → 不安全；
 * - Windows 没有 POSIX 权限位：直接视为安全（跳过检查，不误报）。
 */
export function checkCredentialFilePermission(
  stat: FileStatLike,
  options: CredentialPermissionOptions = {},
): CredentialPermissionVerdict {
  const platform = options.platform ?? process.platform;
  if (platform === "win32") return { safe: true };
  const actualMode = formatFileMode(stat.mode);
  if ((stat.mode & 0o077) !== 0) {
    return { safe: false, issue: "group-or-other", actualMode };
  }
  const euid = currentEuid(options);
  if (stat.uid !== undefined && euid !== undefined && stat.uid !== euid) {
    return { safe: false, issue: "owner", actualMode, uid: stat.uid, euid };
  }
  return { safe: true };
}

/** 判断解析后的配置是否含明文 apiKey（providers.<name>.apiKey 为非空字符串）。 */
export function configHasPlaintextApiKey(raw: unknown): boolean {
  if (!isPlainObject(raw)) return false;
  const providers = raw["providers"];
  if (!isPlainObject(providers)) return false;
  for (const provider of Object.values(providers)) {
    if (!isPlainObject(provider)) continue;
    const apiKey = provider["apiKey"];
    if (typeof apiKey === "string" && apiKey.trim().length > 0) return true;
  }
  return false;
}

function insecurePermissionMessage(filePath: string, verdict: Exclude<CredentialPermissionVerdict, { safe: true }>): string {
  if (verdict.issue === "owner") {
    return [
      `配置文件包含明文 apiKey，但文件属主不是当前用户，已拒绝加载：${filePath}`,
      `当前权限：${verdict.actualMode}；文件属主 UID：${verdict.uid}，当前用户 UID：${verdict.euid}；要求属主为当前用户且权限 ${CREDENTIAL_FILE_MODE_TEXT}。`,
      `请运行：chmod 600 ${filePath}，并确认文件属主为当前运行声呐的用户后重试。`,
      "若改用 apiKeyEnv 引用环境变量，则不受此检查限制。",
    ].join("\n");
  }
  return [
    `配置文件包含明文 apiKey，但文件权限过宽，已拒绝加载：${filePath}`,
    `当前权限：${verdict.actualMode}；要求 ${CREDENTIAL_FILE_MODE_TEXT}（仅属主可读写，同组与其他用户不可访问）。`,
    `请运行：chmod 600 ${filePath}（或运行 sonar --fix-permissions 自动收紧）后重试。`,
    "若改用 apiKeyEnv 引用环境变量，则不受此检查限制。",
  ].join("\n");
}

/**
 * 含明文 apiKey 的 config.json 必须为 0600 且属主为当前用户；
 * 否则抛 ConfigError（中文消息含路径、实际权限与修复命令，绝不打印 apiKey）。
 * 仅用 apiKeyEnv 或没有凭据的配置不受影响；Windows 跳过检查。
 */
export function checkConfigCredentialPermissions(
  filePath: string,
  raw: unknown,
  options: CredentialPermissionOptions = {},
): void {
  if (!configHasPlaintextApiKey(raw)) return;
  const platform = options.platform ?? process.platform;
  if (platform === "win32") return;
  let stat;
  try {
    stat = statSync(filePath);
  } catch (error) {
    throw new ConfigError(
      "unreadable",
      filePath,
      `无法读取配置文件权限：${filePath}\n${errorDetail(error)}`,
    );
  }
  const verdict = checkCredentialFilePermission({ mode: stat.mode, uid: stat.uid }, options);
  if (!verdict.safe) {
    throw new ConfigError("insecure-permissions", filePath, insecurePermissionMessage(filePath, verdict));
  }
}

/** 解析配置文本为原始 JSON 对象（不校验字段；非法 JSON → invalid-json）。 */
export function parseConfigJson(filePath: string, text: string): unknown {
  const source = text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
  try {
    return JSON.parse(source);
  } catch (error) {
    throw new ConfigError(
      "invalid-json",
      filePath,
      `配置文件不是合法的 JSON：${filePath}\n解析错误：${errorDetail(error)}`,
    );
  }
}

function missingConfigMessage(filePath: string): string {
  return [
    `未找到配置文件：${filePath}`,
    "请创建该文件（JSON 格式），例如：",
    "{",
    '  "model": "your-model",',
    '  "providers": {',
    '    "local": { "protocol": "openai", "baseUrl": "http://127.0.0.1:8080/v1" }',
    "  },",
    '  "models": {',
    '    "your-model": { "provider": "local", "contextWindow": 128000 }',
    "  }",
    "}",
    "可用 SONAR_HOME 环境变量覆盖配置目录（默认 ~/.sonar）。",
  ].join("\n");
}

/**
 * 从 $SONAR_HOME/config.json 读取并校验配置。
 * 含明文 apiKey 的配置文件必须为 0600 且属主为当前用户，否则拒绝加载（insecure-permissions）。
 */
export function loadConfig(
  sonarHome: string,
  options: CredentialPermissionOptions = {},
): ResolvedSonarConfig {
  const { configFile: filePath } = sonarPathsFromHome(sonarHome);
  let text: string;
  try {
    text = readFileSync(filePath, "utf8");
  } catch (error) {
    if ((error as { code?: string }).code === "ENOENT") {
      throw new ConfigError("missing", filePath, missingConfigMessage(filePath));
    }
    throw new ConfigError("unreadable", filePath, `无法读取配置文件：${filePath}\n${errorDetail(error)}`);
  }
  const raw = parseConfigJson(filePath, text);
  checkConfigCredentialPermissions(filePath, raw, options);
  return validateConfig(raw, filePath);
}

/** 按环境变量（SONAR_HOME 可覆盖）读取配置。 */
export function loadConfigFromEnv(env: Env = process.env): ResolvedSonarConfig {
  return loadConfig(resolveSonarHome(env));
}

export type FixConfigPermissionsResult =
  | { status: "fixed"; path: string; previousMode: string; newMode: string }
  | { status: "already-safe"; path: string; mode: string }
  | { status: "no-credential"; path: string }
  | { status: "skipped-platform"; path: string }
  | { status: "cannot-fix-owner"; path: string; actualMode: string; uid: number; euid: number };

/**
 * 凭据文件权限修复入口（对应 `sonar --fix-permissions`）：
 * - 只处理「能解析且确认含明文 apiKey」的 config.json；不含明文 apiKey（如仅 apiKeyEnv）绝不改权限；
 * - 权限过宽（group/other 任意位）→ chmod 0600 并返回 fixed；
 * - 已是 0600 且属主正确 → already-safe；
 * - 属主不是当前用户 → cannot-fix-owner（不改动，交给用户/属主处理）；
 * - 非法 JSON 或缺文件 → 抛出 ConfigError（不改动文件）；
 * - Windows 无 POSIX 权限位 → skipped-platform（不改动）。
 */
export function fixConfigPermissions(
  sonarHome: string,
  options: CredentialPermissionOptions = {},
): FixConfigPermissionsResult {
  const { configFile: filePath } = sonarPathsFromHome(sonarHome);
  const platform = options.platform ?? process.platform;
  if (platform === "win32") return { status: "skipped-platform", path: filePath };

  let text: string;
  try {
    text = readFileSync(filePath, "utf8");
  } catch (error) {
    if ((error as { code?: string }).code === "ENOENT") {
      throw new ConfigError("missing", filePath, missingConfigMessage(filePath));
    }
    throw new ConfigError("unreadable", filePath, `无法读取配置文件：${filePath}\n${errorDetail(error)}`);
  }

  const raw = parseConfigJson(filePath, text);
  if (!configHasPlaintextApiKey(raw)) return { status: "no-credential", path: filePath };

  let stat;
  try {
    stat = statSync(filePath);
  } catch (error) {
    throw new ConfigError("unreadable", filePath, `无法读取配置文件权限：${filePath}\n${errorDetail(error)}`);
  }

  // 先核对属主：不是当前用户的文件不代为改权限（chmod 也无法修正属主）。
  const euid = currentEuid(options);
  if (stat.uid !== undefined && euid !== undefined && stat.uid !== euid) {
    return {
      status: "cannot-fix-owner",
      path: filePath,
      actualMode: formatFileMode(stat.mode),
      uid: stat.uid,
      euid,
    };
  }
  const verdict = checkCredentialFilePermission({ mode: stat.mode, uid: stat.uid }, options);
  if (verdict.safe) return { status: "already-safe", path: filePath, mode: formatFileMode(stat.mode) };
  if (verdict.issue === "owner") {
    // 理论上已被上面的属主检查覆盖；保持穷尽分支。
    return {
      status: "cannot-fix-owner",
      path: filePath,
      actualMode: verdict.actualMode,
      uid: verdict.uid,
      euid: verdict.euid,
    };
  }

  const previousMode = verdict.actualMode;
  try {
    chmodSync(filePath, CREDENTIAL_FILE_MODE);
  } catch (error) {
    throw new ConfigError(
      "insecure-permissions",
      filePath,
      `无法收紧配置文件权限：${filePath}\n${errorDetail(error)}`,
    );
  }

  // chmod 后再核对一次：若属主仍不是当前用户，不能算修复成功。
  let afterStat;
  try {
    afterStat = statSync(filePath);
  } catch (error) {
    throw new ConfigError("unreadable", filePath, `无法读取配置文件权限：${filePath}\n${errorDetail(error)}`);
  }
  const afterVerdict = checkCredentialFilePermission({ mode: afterStat.mode, uid: afterStat.uid }, options);
  if (!afterVerdict.safe) {
    if (afterVerdict.issue === "owner") {
      return {
        status: "cannot-fix-owner",
        path: filePath,
        actualMode: afterVerdict.actualMode,
        uid: afterVerdict.uid,
        euid: afterVerdict.euid,
      };
    }
    throw new ConfigError(
      "insecure-permissions",
      filePath,
      `收紧权限后仍不安全：${filePath}\n当前权限：${afterVerdict.actualMode}；要求 ${CREDENTIAL_FILE_MODE_TEXT}。`,
    );
  }
  return { status: "fixed", path: filePath, previousMode, newMode: CREDENTIAL_FILE_MODE_TEXT };
}
