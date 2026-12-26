/**
 * `sonar acp` — ACP（Agent Client Protocol）1.x agent 端（stdio，行分隔 JSON-RPC 2.0）。
 *
 * 协议口径（对齐官方 ACP v1 schema / 文档，2026-12）：
 * - 传输：stdin/stdout 每行一条 JSON-RPC 消息（JSON 内不含换行）；stdout 只允许合法 ACP 消息，
 *   日志/诊断一律走 stderr。ACP 不使用批量请求。
 * - Agent 端方法：initialize、session/new、session/load、session/resume、session/options、
 *   session/prompt、session/set_config_option；通知：session/cancel（客户端→agent）、
 *   session/update（agent→客户端：agent_message_chunk / agent_thought_chunk / tool_call /
 *   tool_call_update / available_commands_update / config_option_update / session_info_update）。
 * - 权限听声呐自己的（ADR-0007）：默认 full-access；ask 模式下**绝不**向宿主发
 *   `session/request_permission`，而是把该工具按拒绝结果回填给模型继续（与 `-p` 非交互口径一致）。
 * - 回合循环完全复用 core 的 runTurn：同 provider / 6 内置工具 + skill + MCP / 提示词三层 /
 *   会话树（append-only JSONL）/ 自动压缩 / 取消与中断补偿；这里只做 ACP 事件映射与会话装配。
 * - 无隐藏 prompt：system 只由 SYSTEM.md（resolveSystemPrompt）构成，AGENTS/skills 注入块由
 *   runTurn 按既有语义写入会话树，绝不在代码里拼接提示词。
 */
import { existsSync } from "node:fs";
import { isAbsolute } from "node:path";
import { EFFORT_LEVELS, type ChatProvider, type EffortLevel } from "@sonar/ai";
import {
  compactSession,
  connectMcpServers,
  createBuiltinTools,
  discoverSkills,
  formatTokenCount,
  loadSession,
  loadSkill,
  parseToolArguments,
  resolveContextStatus,
  resolveSystemPrompt,
  runTurn,
  SessionError,
  sessionFilePath,
  SessionStore,
  SKILL_TOOL_DESCRIPTION,
  SKILL_TOOL_NAME,
  skillRootPaths,
  summarizeUsage,
  isValidSessionId,
  type McpManager,
  type McpServerConfig,
  type SessionStore as SessionStoreType,
  type SystemPromptSource,
  type ToolDefinition,
} from "@sonar/core";
import { SLASH_COMMANDS, parseSlashInput, type ParsedSlashInput } from "@sonar/tui";
import type { ResolvedSonarConfig, Env, PermissionMode } from "./config.ts";
import { createProviderFromConfig } from "./provider.ts";
import { sonarPathsFromHome } from "./config.ts";

// ---------------------------------------------------------------------------
// 常量与对外可读的诊断文案
// ---------------------------------------------------------------------------

/** 本 agent 支持的 ACP 主版本（initialize 协商用）。 */
export const ACP_PROTOCOL_VERSION = 1;

/** initialize 返回的 agentInfo（name/version 必填，title 供 UI 展示）。 */
export const ACP_AGENT_INFO = { name: "sonar", title: "声呐", version: "0.1.0" } as const;

/**
 * ACP 模式下 ask 权限的非交互拒绝文案：声呐不向宿主发 session/request_permission，
 * 也没有本地确认通道 → 与 `-p` 自动拒绝口径一致，把拒绝结果回填模型继续回合。
 */
export const ACP_ASK_DENIED_CONTENT =
  "当前为 ACP 模式且权限模式为 ask：声呐不向宿主请求权限审批，也没有本地确认通道；已跳过该工具。";

/** ACP 模式下已本地实现的 slash 命令（其余 24 条中的命令明确标注为后续版本）。 */
export const ACP_IMPLEMENTED_COMMANDS: ReadonlySet<string> = new Set([
  "help",
  "model",
  "effort",
  "tools",
  "context",
  "usage",
  "compact",
  "permissions",
  "session",
  "rename",
  "settings",
  "system",
  "skills",
  "mcp",
]);

/** slash 命令的参数提示（AvailableCommand.input.hint；无参数命令不带 input）。 */
const COMMAND_INPUT_HINTS: Readonly<Record<string, string>> = {
  model: "模型 id",
  effort: "off / low / medium / high",
  compact: "可选：补充压缩指令",
  skills: "可选：技能名",
  permissions: "可选：ask 或 full-access",
  rename: "新的会话标题",
};

// ---------------------------------------------------------------------------
// JSON-RPC / ACP 基础类型与校验
// ---------------------------------------------------------------------------

export type JsonRpcId = string | number | null;
export type JsonObject = Record<string, unknown>;

export type AcpStopReason = "end_turn" | "max_tokens" | "max_turn_requests" | "refusal" | "cancelled";

/** ACP/JSON-RPC 可预期错误：转成 { code, message, data? } 回给客户端，不崩溃。 */
export class AcpRpcError extends Error {
  readonly code: number;
  readonly data?: unknown;

  constructor(code: number, message: string, data?: unknown) {
    super(message);
    this.name = "AcpRpcError";
    this.code = code;
    if (data !== undefined) this.data = data;
  }
}

export function isPlainObject(value: unknown): value is JsonObject {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function hasOwn(object: JsonObject, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(object, key);
}

function invalidParams(message: string): AcpRpcError {
  return new AcpRpcError(-32602, message);
}

function paramsObject(method: string, params: unknown): JsonObject {
  if (params === undefined || params === null) return {};
  if (!isPlainObject(params)) {
    throw invalidParams(`${method} 的 params 必须是 JSON 对象。`);
  }
  return params;
}

function requireStringField(
  params: JsonObject,
  field: string,
  context: string,
): string {
  const value = params[field];
  if (typeof value !== "string" || value.trim().length === 0) {
    throw invalidParams(`${context} 缺少必填字段 ${field}（非空字符串）。`);
  }
  return value;
}

function requireAbsoluteCwd(params: JsonObject, context: string): string {
  const contextValue = params["cwd"];
  if (typeof contextValue !== "string" || contextValue.trim().length === 0) {
    throw invalidParams(`${context} 缺少必填字段 cwd（绝对路径字符串）。`);
  }
  if (!isAbsolute(contextValue)) {
    throw invalidParams(`${context} 的 cwd 必须是绝对路径，实际为 ${JSON.stringify(contextValue)}。`);
  }
  return contextValue;
}

function parseStringArray(raw: unknown, context: string): string[] {
  if (raw === undefined || raw === null) return [];
  if (!Array.isArray(raw)) throw invalidParams(`${context} 必须是字符串数组。`);
  const result: string[] = [];
  raw.forEach((item, index) => {
    if (typeof item !== "string") {
      throw invalidParams(`${context}[${index}] 必须是字符串。`);
    }
    result.push(item);
  });
  return result;
}

/** ACP 的 [{ name, value }] 数组 → 键值对象（headers / env）。 */
function parseNameValuePairs(raw: unknown, context: string): Record<string, string> {
  if (raw === undefined || raw === null) return {};
  if (!Array.isArray(raw)) throw invalidParams(`${context} 必须是 { name, value } 数组。`);
  const pairs: Record<string, string> = {};
  raw.forEach((item, index) => {
    if (!isPlainObject(item)) {
      throw invalidParams(`${context}[${index}] 必须是 { name, value } 对象。`);
    }
    const name = item["name"];
    const value = item["value"];
    if (typeof name !== "string" || name.trim().length === 0) {
      throw invalidParams(`${context}[${index}].name 必须是非空字符串。`);
    }
    if (typeof value !== "string") {
      throw invalidParams(`${context}[${index}].value 必须是字符串。`);
    }
    pairs[name] = value;
  });
  return pairs;
}

/**
 * ACP session/new / load / resume 的 mcpServers（McpServer[]）→ core 的服务器配置表。
 * 支持 stdio（command/args/env）与 http（url/headers）；SSE 未声明能力，收到即 -32602 中文错误。
 */
export function parseAcpMcpServers(raw: unknown): Record<string, McpServerConfig> {
  if (raw === undefined || raw === null) return {};
  if (!Array.isArray(raw)) throw invalidParams("mcpServers 必须是数组。");
  const servers: Record<string, McpServerConfig> = {};
  const uniqueName = (base: string): string => {
    let name = base;
    let counter = 1;
    while (hasOwn(servers, name)) {
      name = `${base}-acp${counter > 1 ? `-${counter}` : ""}`;
      counter += 1;
    }
    return name;
  };
  raw.forEach((item, index) => {
    const at = `mcpServers[${index}]`;
    if (!isPlainObject(item)) throw invalidParams(`${at} 必须是对象。`);
    const name = item["name"];
    if (typeof name !== "string" || name.trim().length === 0) {
      throw invalidParams(`${at}.name 必须是非空字符串。`);
    }
    const type = item["type"];
    if (type === "sse") {
      throw invalidParams(`${at} 使用了 SSE 传输（${name}）：当前 ACP agent 只支持 stdio 与 http MCP 服务器。`);
    }
    if (type === "http") {
      const url = item["url"];
      if (typeof url !== "string" || url.trim().length === 0) {
        throw invalidParams(`${at}.url 必须是非空字符串（HTTP MCP 服务器地址）。`);
      }
      const headers = parseNameValuePairs(item["headers"], `${at}.headers`);
      const config: McpServerConfig = { type: "http", url };
      if (Object.keys(headers).length > 0) config.headers = headers;
      servers[uniqueName(name)] = config;
      return;
    }
    if (type !== undefined && type !== null && type !== "stdio") {
      throw invalidParams(`${at}.type 无效：${JSON.stringify(type)}（支持省略/stdio 与 http）。`);
    }
    const command = item["command"];
    if (typeof command !== "string" || command.trim().length === 0) {
      throw invalidParams(`${at}.command 必须是非空字符串（stdio MCP 服务器命令）。`);
    }
    const args = parseStringArray(item["args"], `${at}.args`);
    const env = parseNameValuePairs(item["env"], `${at}.env`);
    const config: McpServerConfig = { type: "stdio", command };
    if (args.length > 0) config.args = args;
    if (Object.keys(env).length > 0) config.env = env;
    servers[uniqueName(name)] = config;
  });
  return servers;
}

// ---------------------------------------------------------------------------
// 配置项（model / effort）与 available commands
// ---------------------------------------------------------------------------

export interface AcpConfigOptionSelectValue {
  value: string;
  name: string;
  description?: string;
}

export interface AcpConfigOption {
  id: string;
  name: string;
  description?: string;
  category?: string;
  type: "select";
  currentValue: string;
  options: AcpConfigOptionSelectValue[];
}

/** 生成会话配置项快照（ACP configOptions；模型与思考强度，下一回合生效）。 */
export function buildConfigOptions(
  config: ResolvedSonarConfig,
  modelId: string,
  effort: EffortLevel,
): AcpConfigOption[] {
  const modelIds = Object.keys(config.models);
  return [
    {
      id: "model",
      name: "模型",
      description: "本会话使用的模型（下一回合生效）",
      category: "model",
      type: "select",
      currentValue: modelId,
      options: modelIds.map((id) => ({ value: id, name: id })),
    },
    {
      id: "effort",
      name: "思考强度",
      description: "思考强度档位（off/low/medium/high；下一回合生效）",
      category: "thought_level",
      type: "select",
      currentValue: effort,
      options: EFFORT_LEVELS.map((level) => ({ value: level, name: level })),
    },
  ];
}

/**
 * 24 条 slash 命令（与 TUI 的 SLASH_COMMANDS 同一份清单/描述），
 * 描述后明确标注 ACP 模式「已实现」还是「未实现，后续版本」。
 */
export function buildAvailableCommands(): Array<{ name: string; description: string; input?: { hint: string } }> {
  return SLASH_COMMANDS.map((def) => {
    const statusLabel = ACP_IMPLEMENTED_COMMANDS.has(def.name)
      ? " · ACP 已实现"
      : " · ACP 未实现（后续版本）";
    const hint = COMMAND_INPUT_HINTS[def.name];
    return {
      name: def.name,
      description: `${def.description}${statusLabel}`,
      ...(hint !== undefined ? { input: { hint } } : {}),
    };
  });
}

// ---------------------------------------------------------------------------
// AgentEvent → ACP session/update 映射
// ---------------------------------------------------------------------------

type AcpToolKind = "read" | "edit" | "delete" | "move" | "search" | "execute" | "think" | "fetch" | "switch_mode" | "other";

function toolKindFor(name: string): AcpToolKind {
  switch (name) {
    case "read":
    case "skill":
      return "read";
    case "write":
    case "edit":
      return "edit";
    case "bash":
      return "execute";
    case "glob":
    case "grep":
      return "search";
    default:
      return "other";
  }
}

function sarg(args: JsonObject, key: string): string | undefined {
  const value = args[key];
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

/** 工具调用的人类可读标题（用于 tool_call.title；模型给的原始参数仍留在 rawInput）。 */
export function toolTitleFor(name: string, rawArguments: string): string {
  const parsed = parseToolArguments(rawArguments);
  if (!parsed.ok) {
    const compactRaw = rawArguments.trim();
    return compactRaw.length > 0 ? `${name} ${compactRaw.slice(0, 80)}` : name;
  }
  const args = parsed.value;
  switch (name) {
    case "read": {
      const path = sarg(args, "path");
      return path !== undefined ? `读取文件：${path}` : "读取文件";
    }
    case "write": {
      const path = sarg(args, "path");
      return path !== undefined ? `写入文件：${path}` : "写入文件";
    }
    case "edit": {
      const path = sarg(args, "path");
      return path !== undefined ? `编辑文件：${path}` : "编辑文件";
    }
    case "bash": {
      const command = sarg(args, "command");
      return command !== undefined ? `运行命令：${command}` : "运行命令";
    }
    case "glob": {
      const pattern = sarg(args, "pattern");
      return pattern !== undefined ? `查找文件：${pattern}` : "查找文件";
    }
    case "grep": {
      const pattern = sarg(args, "pattern");
      return pattern !== undefined ? `搜索内容：${pattern}` : "搜索内容";
    }
    case "skill": {
      const skillName = sarg(args, "name");
      return skillName !== undefined ? `加载技能：${skillName}` : "加载技能";
    }
    default:
      return name;
  }
}

/** rawInput：合法 JSON 对象直接用原对象；否则保留原始字符串（ACP rawInput 允许任意 JSON 值）。 */
function rawToolInput(rawArguments: string): unknown {
  const parsed = parseToolArguments(rawArguments);
  if (parsed.ok) return parsed.value;
  const trimmed = rawArguments.trim();
  return trimmed.length > 0 ? trimmed : {};
}

/** 一轮 assistant 完成后的 stopReason 映射（provider finish_reason → ACP StopReason）。 */
export function stopReasonFromFinish(reason: string | null): AcpStopReason {
  if (reason === "length" || reason === "max_tokens" || reason === "max_output_tokens") return "max_tokens";
  return "end_turn";
}

// ---------------------------------------------------------------------------
// AcpServer：stdio 会话、方法分发与回合驱动
// ---------------------------------------------------------------------------

interface ActiveTurn {
  readonly controller: AbortController;
  readonly done: Promise<void>;
}

interface AcpSessionState {
  readonly id: string;
  readonly cwd: string;
  readonly store: SessionStoreType;
  modelId: string;
  effort: EffortLevel;
  permissions: PermissionMode;
  mcpManager: McpManager | undefined;
  tools: ToolDefinition[];
  activeTurn: ActiveTurn | undefined;
}

interface RequestOutcome {
  result: unknown;
  /** 响应写回之后再发的通知（available_commands_update / config_option_update）。 */
  afterResponse?: () => void;
}

export interface AcpServerOptions {
  readonly config: ResolvedSonarConfig;
  readonly env: Env;
  readonly dataDir: string;
  readonly sonarHome: string;
  /** 写一行 JSON-RPC 消息到 stdout（由调用方追加换行；只允许合法 ACP 消息）。 */
  readonly writeLine: (line: string) => void;
  /** 诊断日志（stderr；不写 stdout）。 */
  readonly log?: (line: string) => void;
  /** provider 工厂（缺省按 config + env 装配；便于测试注入）。 */
  readonly providerFactory?: (modelId: string) => ChatProvider;
}

/** ACP agent 端核心：一个进程一个 server，可并发多个 session（sessionId 隔离）。 */
export class AcpServer {
  readonly config: ResolvedSonarConfig;
  private readonly env: Env;
  private readonly dataDir: string;
  private readonly sonarHome: string;
  private readonly writeLine: (line: string) => void;
  private readonly log: ((line: string) => void) | undefined;
  private readonly providerFactory: (modelId: string) => ChatProvider;
  private readonly providers = new Map<string, ChatProvider>();
  private readonly sessions = new Map<string, AcpSessionState>();
  private initialized = false;

  constructor(options: AcpServerOptions) {
    this.config = options.config;
    this.env = options.env;
    this.dataDir = options.dataDir;
    this.sonarHome = options.sonarHome;
    this.writeLine = options.writeLine;
    this.log = options.log;
    this.providerFactory =
      options.providerFactory ??
      ((modelId) => createProviderFromConfig({ ...options.config, model: modelId }, options.env).provider);
  }

  #writeError(line: string): void {
    if (this.log !== undefined) this.log(line);
  }

  #send(message: Record<string, unknown>): void {
    try {
      this.writeLine(JSON.stringify(message));
    } catch (error) {
      this.#writeError(`无法写入 stdout：${errorMessage(error)}\n`);
    }
  }

  #respondResult(id: JsonRpcId, result: unknown): void {
    this.#send({ jsonrpc: "2.0", id, result });
  }

  #respondError(id: JsonRpcId, code: number, message: string, data?: unknown): void {
    this.#send({
      jsonrpc: "2.0",
      id,
      error: { code, message, ...(data !== undefined ? { data } : {}) },
    });
  }

  #notify(method: string, params: JsonObject): void {
    this.#send({ jsonrpc: "2.0", method, params });
  }

  #sessionUpdate(sessionId: string, update: JsonObject): void {
    this.#notify("session/update", { sessionId, update });
  }

  /**
   * 主循环：按行读取 stdin，逐条处理 JSON-RPC 消息（请求并发分发，通知立即处理），
   * stdin EOF 时取消未完成回合并关闭 MCP 连接后返回。
   */
  async run(input: AsyncIterable<Uint8Array | string>): Promise<void> {
    const decoder = new TextDecoder();
    let buffer = "";
    try {
      for await (const chunk of input) {
        buffer += typeof chunk === "string" ? chunk : decoder.decode(chunk, { stream: true });
        let newline = buffer.indexOf("\n");
        while (newline >= 0) {
          const line = buffer.slice(0, newline);
          buffer = buffer.slice(newline + 1);
          this.handleLine(line);
          newline = buffer.indexOf("\n");
        }
      }
      const tail = buffer.replace(/\r$/, "");
      if (tail.trim().length > 0) this.handleLine(tail);
    } finally {
      await this.shutdown();
    }
  }

  /** 处理一行原始文本（解析失败回 -32700 解析错误，不崩溃）。 */
  handleLine(line: string): void {
    const trimmed = line.trim();
    if (trimmed.length === 0) return;
    let parsed: unknown;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      this.#respondError(null, -32700, "解析错误（Parse error）：该行不是合法的 JSON。");
      return;
    }
    if (Array.isArray(parsed)) {
      this.#respondError(null, -32600, "无效请求：ACP 不使用 JSON-RPC 批量消息。");
      return;
    }
    if (!isPlainObject(parsed)) {
      this.#respondError(null, -32600, "无效请求：JSON-RPC 消息必须是 JSON 对象。");
      return;
    }
    this.handleMessageObject(parsed);
  }

  private handleMessageObject(message: JsonObject): void {
    const rawId = message["id"];
    const hasId = hasOwn(message, "id");
    const validId =
      typeof rawId === "string" || (typeof rawId === "number" && Number.isFinite(rawId)) ? rawId : null;

    if (message["jsonrpc"] !== "2.0") {
      // 通知（有 method、无 id）按 JSON-RPC 规范不回执；请求则回 -32600。
      if (!hasId && typeof message["method"] === "string") return;
      this.#respondError(hasId ? validId : null, -32600, '无效请求：jsonrpc 字段必须为 "2.0"。');
      return;
    }

    const method = message["method"];
    if (typeof method === "string") {
      if (hasId) {
        if (rawId === null || validId === null) {
          // ACP：方法调用带 id:null 必须回 -32600（id:null），不能当通知处理。
          this.#respondError(
            null,
            -32600,
            "无效请求：RPC 调用必须带字符串/数字 id，通知不应带 id（id:null 非法）。",
          );
          return;
        }
        const params = hasOwn(message, "params") ? message["params"] : undefined;
        void this.dispatchRequest(method, params, validId);
        return;
      }
      this.dispatchNotification(method, hasOwn(message, "params") ? message["params"] : undefined);
      return;
    }

    if (hasOwn(message, "result") || hasOwn(message, "error")) {
      // 客户端对我们发出的请求的响应；本 agent 从不向客户端发请求（绝不发 session/request_permission），忽略即可。
      return;
    }

    this.#respondError(validId, -32600, "无效请求：缺少 method 字段。");
  }

  private dispatchNotification(method: string, params: unknown): void {
    if (!this.initialized) return;
    if (method === "session/cancel") {
      this.cancelSession(params);
      return;
    }
    if (method.startsWith("$")) return; // 协议级扩展通知允许忽略
    // 未知通知无需响应（JSON-RPC 通知没有回执）。
  }

  private async dispatchRequest(method: string, params: unknown, id: JsonRpcId): Promise<void> {
    let outcome: RequestOutcome;
    try {
      if (method !== "initialize" && !this.initialized) {
        throw new AcpRpcError(-32600, `尚未初始化：请先调用 initialize，再调用 ${method}。`);
      }
      outcome = await this.handleRequest(method, params);
    } catch (error) {
      if (error instanceof AcpRpcError) {
        this.#respondError(id, error.code, error.message, error.data);
        return;
      }
      this.#writeError(`处理 ${method} 出错：${errorMessage(error)}\n`);
      this.#respondError(id, -32603, `内部错误：${errorMessage(error)}`);
      return;
    }
    this.#respondResult(id, outcome.result);
    if (outcome.afterResponse !== undefined) {
      try {
        outcome.afterResponse();
      } catch (error) {
        this.#writeError(`发送响应后通知失败：${errorMessage(error)}\n`);
      }
    }
  }

  private async handleRequest(method: string, params: unknown): Promise<RequestOutcome> {
    switch (method) {
      case "initialize":
        return this.handleInitialize(params);
      case "session/new":
        return this.handleSessionNew(params);
      case "session/load":
        return this.handleSessionLoad("session/load", params, true);
      case "session/resume":
        return this.handleSessionLoad("session/resume", params, false);
      case "session/options":
        return this.handleSessionOptions(params);
      case "session/set_config_option":
        return this.handleSetConfigOption(params);
      case "session/prompt":
        return this.handleSessionPrompt(params);
      case "session/cancel": {
        // ACP 规定 session/cancel 是通知；若客户端以请求形式发来，同样执行并回 {}。
        const p = paramsObject("session/cancel", params);
        requireStringField(p, "sessionId", "session/cancel");
        this.cancelSession(p);
        return { result: {} };
      }
      default:
        throw new AcpRpcError(-32601, `未知方法：${method}。`);
    }
  }

  // ─── initialize ────────────────────────────────────────────────────────

  private handleInitialize(params: unknown): RequestOutcome {
    const p = paramsObject("initialize", params);
    const version = p["protocolVersion"];
    if (typeof version !== "number" || !Number.isInteger(version) || version < 1) {
      throw invalidParams("initialize 需要正整数 protocolVersion 字段。");
    }
    this.initialized = true;
    // 版本协商：支持 1.x → 回请求的版本；其它版本回本 agent 支持的最新版本（1）。
    // ACP 版本协商：支持请求版本（本 agent 只支持 1.x）就回同一版本，否则回本 agent 最新支持的版本（1）。
    const negotiated = ACP_PROTOCOL_VERSION;
    return {
      result: {
        protocolVersion: negotiated,
        agentCapabilities: {
          loadSession: true,
          promptCapabilities: { image: false, audio: false, embeddedContext: false },
          mcpCapabilities: { http: true, sse: false },
          sessionCapabilities: { resume: {}, options: {} },
          auth: {},
        },
        agentInfo: { ...ACP_AGENT_INFO },
        authMethods: [],
      },
    };
  }

  // ─── 会话装配与 MCP ───────────────────────────────────────────────────

  private defaultModelId(): string {
    const model = this.config.model;
    if (model === undefined) {
      throw new AcpRpcError(-32603, "未配置模型：请在 config.json 的 model 字段指定默认模型 id。");
    }
    return model;
  }

  private providerFor(modelId: string): ChatProvider {
    const cached = this.providers.get(modelId);
    if (cached !== undefined) return cached;
    const provider = this.providerFactory(modelId);
    this.providers.set(modelId, provider);
    return provider;
  }

  private toolsForSession(mcpManager: McpManager | undefined): ToolDefinition[] {
    return mcpManager === undefined
      ? createBuiltinTools()
      : [...createBuiltinTools(), ...mcpManager.tools];
  }

  /** 合并 config.mcp.servers 与客户端 session/new/load 传来的 mcpServers，连接并返回 manager。 */
  private async connectSessionMcp(
    cwd: string,
    clientServers: Record<string, McpServerConfig>,
  ): Promise<McpManager | undefined> {
    const merged: Record<string, McpServerConfig> = { ...(this.config.mcp?.servers ?? {}) };
    for (const [name, config] of Object.entries(clientServers)) {
      let key = name;
      let counter = 1;
      while (hasOwn(merged, key)) {
        key = `${name}-acp${counter > 1 ? `-${counter}` : ""}`;
        counter += 1;
      }
      merged[key] = config;
    }
    if (Object.keys(merged).length === 0) return undefined;
    return connectMcpServers(merged, { cwd, env: this.env });
  }

  private newSessionState(store: SessionStoreType, cwd: string): AcpSessionState {
    return {
      id: store.id,
      cwd,
      store,
      modelId: this.defaultModelId(),
      effort: "off",
      permissions: this.config.permissions,
      mcpManager: undefined,
      tools: [],
      activeTurn: undefined,
    };
  }

  private async finishSessionSetup(
    session: AcpSessionState,
    mcpServersRaw: unknown,
  ): Promise<void> {
    const serverConfigs = parseAcpMcpServers(mcpServersRaw);
    session.mcpManager = await this.connectSessionMcp(session.cwd, serverConfigs);
    session.tools = this.toolsForSession(session.mcpManager);
  }

  private sendAvailableCommands(sessionId: string): void {
    this.#sessionUpdate(sessionId, {
      sessionUpdate: "available_commands_update",
      availableCommands: buildAvailableCommands(),
    });
  }

  private configOptionsFor(session: AcpSessionState): AcpConfigOption[] {
    return buildConfigOptions(this.config, session.modelId, session.effort);
  }

  // ─── session/new ───────────────────────────────────────────────────────

  private async handleSessionNew(params: unknown): Promise<RequestOutcome> {
    const p = paramsObject("session/new", params);
    const cwd = requireAbsoluteCwd(p, "session/new");
    const mcpServersRaw = p["mcpServers"];
    if (mcpServersRaw !== undefined && mcpServersRaw !== null && !Array.isArray(mcpServersRaw)) {
      throw invalidParams("session/new 的 mcpServers 必须是数组。");
    }

    const store = new SessionStore({ dataDir: this.dataDir, cwd });
    const session = this.newSessionState(store, cwd);
    // 初始配置项（sessionCapabilities.options 声明后客户端可带；按顺序应用，未知值按 spec 忽略）。
    this.applyInitialConfigOptions(session, p["configOptions"]);
    await this.finishSessionSetup(session, mcpServersRaw);
    this.sessions.set(session.id, session);

    return {
      result: {
        sessionId: session.id,
        configOptions: this.configOptionsFor(session),
      },
      afterResponse: () => this.sendAvailableCommands(session.id),
    };
  }

  // ─── session/load / session/resume ─────────────────────────────────────

  private async handleSessionLoad(
    method: "session/load" | "session/resume",
    params: unknown,
    replay: boolean,
  ): Promise<RequestOutcome> {
    const p = paramsObject(method, params);
    const sessionId = requireStringField(p, "sessionId", method);
    const cwd = requireAbsoluteCwd(p, method);
    const mcpServersRaw = p["mcpServers"];
    if (mcpServersRaw !== undefined && mcpServersRaw !== null && !Array.isArray(mcpServersRaw)) {
      throw invalidParams(`${method} 的 mcpServers 必须是数组。`);
    }

    const existing = this.sessions.get(sessionId);
    if (existing?.activeTurn !== undefined) {
      throw new AcpRpcError(
        -32003,
        `该会话有回合正在运行，暂时无法${replay ? "加载" : "恢复"}：${sessionId}。`,
        { sessionId },
      );
    }

    let store: SessionStoreType;
    try {
      store = loadSession({ dataDir: this.dataDir, cwd, sessionId });
    } catch (error) {
      if (error instanceof SessionError) {
        throw new AcpRpcError(
          -32002,
          `无法${replay ? "加载" : "恢复"}会话：${error.message}`,
          { sessionId },
        );
      }
      throw error;
    }

    const session = this.newSessionState(store, cwd);
    this.applyInitialConfigOptions(session, p["configOptions"]);
    await this.finishSessionSetup(session, mcpServersRaw);

    if (existing?.mcpManager !== undefined) {
      await existing.mcpManager.close().catch(() => {});
    }
    this.sessions.set(sessionId, session);

    if (replay) this.replaySession(session);

    return {
      result: { configOptions: this.configOptionsFor(session) },
      afterResponse: () => this.sendAvailableCommands(session.id),
    };
  }

  /**
   * session/load 的历史回放（响应前发完）：user / assistant 文本与工具调用/结果，
   * 与既有会话树当前分支一致（injected 上下文块不是对话消息，且无 ACP notice 能力，不回放）。
   */
  private replaySession(session: AcpSessionState): void {
    for (const record of session.store.currentBranch()) {
      if (record.role === "user") {
        this.#sessionUpdate(session.id, {
          sessionUpdate: "user_message_chunk",
          messageId: record.id,
          content: { type: "text", text: record.content },
        });
        continue;
      }
      if (record.role === "assistant") {
        if (record.content.length > 0) {
          this.#sessionUpdate(session.id, {
            sessionUpdate: "agent_message_chunk",
            messageId: record.id,
            content: { type: "text", text: record.content },
          });
        }
        for (const call of record.toolCalls ?? []) {
          this.#sessionUpdate(session.id, {
            sessionUpdate: "tool_call",
            toolCallId: call.id,
            title: toolTitleFor(call.name, call.arguments),
            name: call.name,
            kind: toolKindFor(call.name),
            status: "pending",
            rawInput: rawToolInput(call.arguments),
          });
        }
        continue;
      }
      if (record.role === "tool") {
        const ok = record.ok !== false && record.aborted !== true;
        this.#sessionUpdate(session.id, {
          sessionUpdate: "tool_call_update",
          toolCallId: record.toolCallId ?? "",
          status: ok ? "completed" : "failed",
          content: [{ type: "content", content: { type: "text", text: record.content } }],
        });
      }
      // injected（AGENTS / persona / skills / compaction）不进对话回放。
    }
  }

  // ─── session/options ───────────────────────────────────────────────────

  private handleSessionOptions(params: unknown): RequestOutcome {
    const p = paramsObject("session/options", params);
    const cwd = requireAbsoluteCwd(p, "session/options");
    const rawSessionId = p["sessionId"];
    if (rawSessionId !== undefined && rawSessionId !== null) {
      const sessionId = requireStringField(p, "sessionId", "session/options");
      const active = this.sessions.get(sessionId);
      if (active === undefined) {
        const file = isValidSessionId(sessionId)
          ? sessionFilePath({ dataDir: this.dataDir, cwd, sessionId })
          : undefined;
        if (file === undefined || !existsSync(file)) {
          throw new AcpRpcError(-32002, `未找到会话：${sessionId}。`, { sessionId });
        }
      }
    }
    return {
      result: {
        configOptions: buildConfigOptions(this.config, this.defaultModelId(), "off"),
      },
    };
  }

  // ─── session/set_config_option 与 slash 模型/强度设置 ───────────────────

  private trySetModel(session: AcpSessionState, modelId: string): { ok: true } | { ok: false; message: string } {
    if (!hasOwn(this.config.models, modelId)) {
      const available = Object.keys(this.config.models);
      return {
        ok: false,
        message: `未知的模型 id：${JSON.stringify(modelId)}（可用模型：${available.length > 0 ? available.join("、") : "（无）"}）。`,
      };
    }
    try {
      this.providerFor(modelId);
    } catch (error) {
      return {
        ok: false,
        message: `无法切换到模型 ${JSON.stringify(modelId)}：${errorMessage(error)}`,
      };
    }
    session.modelId = modelId;
    return { ok: true };
  }

  private trySetEffort(
    session: AcpSessionState,
    rawValue: string,
    normalizeCase: boolean,
  ): { ok: true; value: EffortLevel } | { ok: false; message: string } {
    const candidate = normalizeCase ? rawValue.trim().toLowerCase() : rawValue;
    if (!(EFFORT_LEVELS as readonly string[]).includes(candidate)) {
      return {
        ok: false,
        message: `未知的思考强度：${JSON.stringify(rawValue)}（可用档位：off、low、medium、high）。`,
      };
    }
    session.effort = candidate as EffortLevel;
    return { ok: true, value: session.effort };
  }

  /**
   * 应用 session/new/load/resume 请求里的 configOptions（InitialSessionConfigOption[]）：
   * - schema 错误 / 重复 configId → -32602（中文）；
   * - 未知 configId、type 不匹配、值不允许 → 按 ACP 规范忽略（保留原值）。
   */
  private applyInitialConfigOptions(session: AcpSessionState, raw: unknown): void {
    if (raw === undefined || raw === null) return;
    if (!Array.isArray(raw)) throw invalidParams("configOptions 必须是数组。");
    const seen = new Set<string>();
    raw.forEach((entry, index) => {
      const at = `configOptions[${index}]`;
      if (!isPlainObject(entry)) throw invalidParams(`${at} 必须是对象。`);
      const configId = entry["configId"];
      if (typeof configId !== "string" || configId.trim().length === 0) {
        throw invalidParams(`${at} 缺少合法的 configId（非空字符串）。`);
      }
      if (seen.has(configId)) throw invalidParams(`configOptions 中 configId 重复：${configId}。`);
      seen.add(configId);
      if (!hasOwn(entry, "value")) throw invalidParams(`${at} 缺少 value 字段。`);
      const type = entry["type"];
      const value = entry["value"];
      if (hasOwn(entry, "type") && type === "boolean") {
        if (typeof value !== "boolean") {
          throw invalidParams(`${at} 声明 type=boolean 时 value 必须是布尔值。`);
        }
        return; // 本 agent 配置项均为 select：type 不匹配 → 按规范忽略该条。
      }
      if (typeof value !== "string") {
        throw invalidParams(`${at}.value 必须是字符串（本 agent 配置项均为 select 类型）。`);
      }
      if (configId === "model") {
        this.trySetModel(session, value); // 无法应用（未知模型/缺凭据）按规范忽略
      } else if (configId === "effort") {
        this.trySetEffort(session, value, false); // 未知档位按规范忽略
      }
      // 未知 configId：忽略。
    });
  }

  private handleSetConfigOption(params: unknown): RequestOutcome {
    const p = paramsObject("session/set_config_option", params);
    const sessionId = requireStringField(p, "sessionId", "session/set_config_option");
    const configId = requireStringField(p, "configId", "session/set_config_option");
    if (!hasOwn(p, "value")) {
      throw invalidParams("session/set_config_option 缺少 value 字段。");
    }
    const session = this.sessions.get(sessionId);
    if (session === undefined) {
      throw new AcpRpcError(-32002, `未找到会话：${sessionId}。`, { sessionId });
    }
    const value = p["value"];
    if (configId !== "model" && configId !== "effort") {
      throw invalidParams(
        `未知的配置项 id：${JSON.stringify(configId)}（可用配置项：model、effort）。`,
      );
    }
    if (hasOwn(p, "type") && p["type"] === "boolean") {
      throw invalidParams(`配置项 ${configId} 为 select 类型，不接受 boolean 值。`);
    }
    if (typeof value !== "string") {
      throw invalidParams(`配置项 ${configId} 的值必须是字符串。`);
    }
    if (configId === "model") {
      const applied = this.trySetModel(session, value);
      if (!applied.ok) throw invalidParams(applied.message);
    } else {
      const applied = this.trySetEffort(session, value, false);
      if (!applied.ok) throw invalidParams(applied.message);
    }
    const configOptions = this.configOptionsFor(session);
    return {
      result: { configOptions },
      afterResponse: () => {
        this.#sessionUpdate(session.id, { sessionUpdate: "config_option_update", configOptions });
      },
    };
  }

  // ─── session/cancel ────────────────────────────────────────────────────

  /** session/cancel 通知：中止该会话当前回合（若存在）；prompt 处理器会回 stopReason cancelled。 */
  private cancelSession(params: unknown): void {
    if (!isPlainObject(params)) return;
    const sessionId = params["sessionId"];
    if (typeof sessionId !== "string") return;
    const session = this.sessions.get(sessionId);
    const turn = session?.activeTurn;
    if (turn !== undefined && !turn.controller.signal.aborted) {
      turn.controller.abort();
    }
  }

  // ─── session/prompt ────────────────────────────────────────────────────

  private async handleSessionPrompt(params: unknown): Promise<RequestOutcome> {
    const p = paramsObject("session/prompt", params);
    const sessionId = requireStringField(p, "sessionId", "session/prompt");
    const session = this.sessions.get(sessionId);
    if (session === undefined) {
      throw new AcpRpcError(-32002, `未找到会话：${sessionId}。`, { sessionId });
    }
    const promptText = extractPromptText(p["prompt"]);
    if (session.activeTurn !== undefined) {
      throw new AcpRpcError(
        -32003,
        `该会话已有回合正在运行：${sessionId}。请等待完成或发送 session/cancel。`,
        { sessionId },
      );
    }

    const controller = new AbortController();
    let resolveDone: () => void = () => {};
    const done = new Promise<void>((resolve) => {
      resolveDone = resolve;
    });
    session.activeTurn = { controller, done };
    try {
      const slash = parseSlashInput(promptText);
      if (slash !== undefined) {
        const reply = await this.runSlashCommand(session, slash, controller.signal);
        if (controller.signal.aborted) {
          return { result: { stopReason: "cancelled" } };
        }
        if (reply.length > 0) {
          this.#sessionUpdate(sessionId, {
            sessionUpdate: "agent_message_chunk",
            content: { type: "text", text: reply },
          });
        }
        return { result: { stopReason: "end_turn" } };
      }
      const stopReason = await this.runAgentTurn(session, promptText, controller.signal);
      return { result: { stopReason } };
    } finally {
      if (session.activeTurn?.controller === controller) {
        session.activeTurn = undefined;
      }
      resolveDone();
    }
  }

  private async runAgentTurn(
    session: AcpSessionState,
    promptText: string,
    signal: AbortSignal,
  ): Promise<AcpStopReason> {
    let provider: ChatProvider;
    try {
      provider = this.providerFor(session.modelId);
    } catch (error) {
      throw new AcpRpcError(-32603, `无法创建模型 provider：${errorMessage(error)}`);
    }
    const modelConfig = this.config.models[session.modelId];
    const contextWindow = modelConfig?.contextWindow;
    const turnOptions = {
      provider,
      cwd: session.cwd,
      tools: session.tools,
      session: session.store as SessionStoreType,
      sonarHome: this.sonarHome,
      effort: session.effort,
      signal,
      // 权限听自己的：full-access 直接放行；ask 自动拒绝并回填结果（绝不向宿主发 session/request_permission）。
      approveTool: () =>
        session.permissions === "ask"
          ? { allow: false, content: ACP_ASK_DENIED_CONTENT }
          : true,
      ...(contextWindow !== undefined ? { contextWindow } : {}),
    };

    let stopReason: AcpStopReason = "end_turn";
    let failure: string | undefined;
    for await (const event of runTurn(turnOptions, promptText)) {
      switch (event.type) {
        case "text":
          if (event.delta.length > 0) {
            this.#sessionUpdate(session.id, {
              sessionUpdate: "agent_message_chunk",
              content: { type: "text", text: event.delta },
            });
          }
          break;
        case "thinking":
          if (event.delta.length > 0) {
            this.#sessionUpdate(session.id, {
              sessionUpdate: "agent_thought_chunk",
              content: { type: "text", text: event.delta },
            });
          }
          break;
        case "tool_call":
          this.#sessionUpdate(session.id, {
            sessionUpdate: "tool_call",
            toolCallId: event.id,
            title: toolTitleFor(event.name, event.arguments),
            name: event.name,
            kind: toolKindFor(event.name),
            status: "in_progress",
            rawInput: rawToolInput(event.arguments),
          });
          break;
        case "tool_result":
          this.#sessionUpdate(session.id, {
            sessionUpdate: "tool_call_update",
            toolCallId: event.toolCallId,
            status: event.ok && event.aborted !== true ? "completed" : "failed",
            content: [
              {
                type: "content",
                content: { type: "text", text: event.content },
              },
            ],
          });
          break;
        case "aborted":
          stopReason = "cancelled";
          break;
        case "done":
          stopReason = stopReasonFromFinish(event.reason);
          break;
        case "error":
          if (event.code === "max_steps") {
            stopReason = "max_turn_requests";
          } else {
            failure = event.message;
          }
          break;
        default:
          // injected / usage / compacted / context / system 等内部事件没有 ACP 1.x 基础对应更新，
          // 保持静默（不虚构协议外 sessionUpdate）。
          break;
      }
    }
    if (signal.aborted) stopReason = "cancelled";
    if (failure !== undefined) {
      throw new AcpRpcError(-32603, `模型回合失败：${failure}`);
    }
    return stopReason;
  }

  // ─── slash 命令（本地处理，不发给模型、不写会话记录；/compact 例外，写压缩摘要） ──

  private resolveSystemSafe(session: AcpSessionState): { source?: SystemPromptSource; error?: string } {
    try {
      const source = resolveSystemPrompt({ cwd: session.cwd, sonarHome: this.sonarHome });
      return source === undefined ? {} : { source };
    } catch (error) {
      return { error: errorMessage(error) };
    }
  }

  private async runSlashCommand(
    session: AcpSessionState,
    slash: ParsedSlashInput,
    signal: AbortSignal,
  ): Promise<string> {
    const def = SLASH_COMMANDS.find((command) => command.name === slash.name);
    if (def === undefined) {
      return `未知命令：/${slash.rawName}。输入 /help 查看可用命令。`;
    }
    if (!ACP_IMPLEMENTED_COMMANDS.has(slash.name)) {
      return `/${slash.name} 为后续版本功能，本版本在 ACP 模式下尚未实现。`;
    }
    switch (slash.name) {
      case "help":
        return this.commandHelp();
      case "model":
        return this.commandModel(session, slash.args);
      case "effort":
        return this.commandEffort(session, slash.args);
      case "tools":
        return this.commandTools(session, slash.args);
      case "context":
        return this.commandContext(session, slash.args);
      case "usage":
        return this.commandUsage(session, slash.args);
      case "compact":
        return await this.commandCompact(session, slash.args, signal);
      case "permissions":
        return this.commandPermissions(session, slash.args);
      case "session":
        return this.commandSession(session, slash.args);
      case "rename":
        return this.commandRename(session, slash.args);
      case "settings":
        return this.commandSettings(session, slash.args);
      case "system":
        return this.commandSystem(session, slash.args);
      case "skills":
        return this.commandSkills(session, slash.args);
      case "mcp":
        return this.commandMcp(session, slash.args);
      default:
        return `/${slash.name} 为后续版本功能，本版本在 ACP 模式下尚未实现。`;
    }
  }

  private commandHelp(): string {
    const implemented = SLASH_COMMANDS.filter((def) => ACP_IMPLEMENTED_COMMANDS.has(def.name)).length;
    const lines = [
      `可用 slash 命令（共 ${SLASH_COMMANDS.length} 条；ACP 已实现 ${implemented} 条，其余标注为后续版本）：`,
    ];
    for (const def of SLASH_COMMANDS) {
      const status = ACP_IMPLEMENTED_COMMANDS.has(def.name)
        ? "ACP 已实现"
        : "ACP 未实现，后续版本";
      const hint = COMMAND_INPUT_HINTS[def.name];
      lines.push(`  /${def.name}${hint !== undefined ? ` <${hint}>` : ""} — ${def.description}（${status}）`);
    }
    return lines.join("\n");
  }

  private commandModel(session: AcpSessionState, args: string): string {
    const modelIds = Object.keys(this.config.models);
    if (args.length === 0) {
      const lines = [`当前模型：${session.modelId}`, `可用模型（${modelIds.length}）：`];
      if (modelIds.length === 0) lines.push("  （未定义任何模型）");
      for (const id of modelIds) {
        lines.push(`  ${id === session.modelId ? "* " : "  "}${id}${id === session.modelId ? "（当前）" : ""}`);
      }
      return lines.join("\n");
    }
    const applied = this.trySetModel(session, args);
    if (!applied.ok) return applied.message;
    const configOptions = this.configOptionsFor(session);
    this.#sessionUpdate(session.id, { sessionUpdate: "config_option_update", configOptions });
    return `模型已切换为：${session.modelId}（下一回合生效）。`;
  }

  private commandEffort(session: AcpSessionState, args: string): string {
    if (args.length === 0) {
      return `当前思考强度：${session.effort}（可用档位：off / low / medium / high）。`;
    }
    const applied = this.trySetEffort(session, args, true);
    if (!applied.ok) return applied.message;
    const configOptions = this.configOptionsFor(session);
    this.#sessionUpdate(session.id, { sessionUpdate: "config_option_update", configOptions });
    return `思考强度已设为：${session.effort}（下一回合生效）。`;
  }

  private commandTools(session: AcpSessionState, args: string): string {
    if (args.length > 0) return "用法：/tools（列出可用工具，不接受参数）。";
    const listed: Array<{ name: string; description: string; source: string }> = [];
    const builtinNames = new Set(createBuiltinTools().map((tool) => tool.name));
    for (const tool of session.tools) {
      const origin = session.mcpManager?.originOf(tool.name);
      const source = builtinNames.has(tool.name)
        ? "内置"
        : origin !== undefined
          ? `MCP：${origin.server}`
          : "外部";
      listed.push({ name: tool.name, description: tool.description, source });
    }
    const discovered = discoverSkills({ cwd: session.cwd, sonarHome: this.sonarHome });
    if (discovered.skills.length > 0 && !listed.some((tool) => tool.name === SKILL_TOOL_NAME)) {
      listed.push({ name: SKILL_TOOL_NAME, description: SKILL_TOOL_DESCRIPTION, source: "内置" });
    }
    if (listed.length === 0) return "当前没有可用工具。";
    const lines = [`可用工具（共 ${listed.length} 个）：`];
    for (const tool of listed) {
      lines.push(`  ${tool.name}（${tool.source}）：${tool.description}`);
    }
    return lines.join("\n");
  }

  private commandContext(session: AcpSessionState, args: string): string {
    if (args.length > 0) return "用法：/context（查看当前上下文占用明细，不接受参数）。";
    const systemInfo = this.resolveSystemSafe(session);
    const modelConfig = this.config.models[session.modelId];
    const status = resolveContextStatus({
      branch: session.store.currentBranch(),
      ...(systemInfo.source !== undefined ? { system: systemInfo.source.content } : {}),
      ...(modelConfig?.contextWindow !== undefined ? { contextWindow: modelConfig.contextWindow } : {}),
    });
    const lines = [
      "当前上下文占用：",
      `  占用：${formatTokenCount(status.usedTokens)} tokens（${status.source === "usage" ? "最近真实用量" : "估算"}）`,
      "  分段：",
      `    system：${status.breakdown.system}`,
      `    injected：${status.breakdown.injected}`,
      `    user：${status.breakdown.user}`,
      `    assistant：${status.breakdown.assistant}`,
      `    tool：${status.breakdown.tool}`,
      `    合计：${status.breakdown.total}`,
      status.contextWindow !== undefined
        ? `  上下文窗口：${formatTokenCount(status.contextWindow)}（${status.contextWindow} tokens）`
        : "  上下文窗口：（未配置）",
      `  预留输出：${status.reserveTokens} tokens`,
      status.thresholdTokens !== undefined
        ? `  自动压缩阈值：${formatTokenCount(status.thresholdTokens)} tokens`
        : "  自动压缩阈值：（未启用）",
      status.compacted
        ? `  是否已压缩：是（摘要节点 ${status.summaryRecordId ?? "（未知）"}）`
        : "  是否已压缩：否",
    ];
    if (systemInfo.error !== undefined) {
      lines.push(`  注意：SYSTEM 读取失败，估算未计入 system：${systemInfo.error}`);
    }
    return lines.join("\n");
  }

  private commandUsage(session: AcpSessionState, args: string): string {
    if (args.length > 0) return "用法：/usage（查看当前会话累计用量，不接受参数）。";
    const systemInfo = this.resolveSystemSafe(session);
    const modelConfig = this.config.models[session.modelId];
    const summary = summarizeUsage({
      branch: session.store.currentBranch(),
      ...(systemInfo.source !== undefined ? { system: systemInfo.source.content } : {}),
      ...(modelConfig?.contextWindow !== undefined ? { contextWindow: modelConfig.contextWindow } : {}),
    });
    return [
      "当前会话累计用量：",
      `  输入：${summary.total.inputTokens} tokens`,
      `  输出：${summary.total.outputTokens} tokens`,
      `  合计：${summary.total.totalTokens} tokens`,
      summary.reportedRequests > 0
        ? `  模型请求次数：${summary.reportedRequests}（其中压缩请求 ${summary.compactionRequests}）`
        : "  尚无真实用量回报",
      `  上次上下文估算：${formatTokenCount(summary.lastEstimateTokens)} tokens`,
    ].join("\n");
  }

  private async commandCompact(
    session: AcpSessionState,
    args: string,
    signal: AbortSignal,
  ): Promise<string> {
    if (session.store.currentBranch().length === 0) return "当前会话还没有可压缩的内容。";
    let provider: ChatProvider;
    try {
      provider = this.providerFor(session.modelId);
    } catch (error) {
      return `无法压缩：${errorMessage(error)}`;
    }
    const systemInfo = this.resolveSystemSafe(session);
    const modelConfig = this.config.models[session.modelId];
    const instruction = args.trim();
    try {
      const result = await compactSession({
        provider,
        session: session.store,
        ...(systemInfo.source !== undefined ? { system: systemInfo.source.content } : {}),
        ...(modelConfig?.contextWindow !== undefined ? { contextWindow: modelConfig.contextWindow } : {}),
        ...(instruction.length > 0 ? { instruction } : {}),
        signal,
      });
      return [
        `已压缩当前对话：保留最近 ${result.keptMessages} 条消息，摘要节点 ${result.record.id}，上下文 ${formatTokenCount(result.beforeTokens)} → ${formatTokenCount(result.afterTokens)} tokens。`,
        "",
        result.summary,
      ].join("\n");
    } catch (error) {
      if (signal.aborted) return "";
      return `压缩失败：${errorMessage(error)}`;
    }
  }

  private commandPermissions(session: AcpSessionState, args: string): string {
    if (args.length === 0) {
      return `当前权限模式：${session.permissions}（ACP 模式下权限听声呐自己的配置，不向宿主发送 session/request_permission）。`;
    }
    if (args !== "ask" && args !== "full-access") {
      return `未知的权限模式：${JSON.stringify(args)}（可用值：ask、full-access）。`;
    }
    session.permissions = args as PermissionMode;
    return `权限模式已切换为：${session.permissions}（仅当前会话有效；重启后以 config.json 的 permissions 为准）。`;
  }

  private commandSession(session: AcpSessionState, args: string): string {
    if (args.length > 0) return "用法：/session（查看当前会话信息，不接受参数）。";
    const records = session.store.list();
    const title = session.store.title();
    const lines = [
      "当前会话信息：",
      `  会话 ID：${session.id}`,
      `  标题：${title ?? "（未命名）"}`,
      `  工作目录：${session.cwd}`,
      `  模型：${session.modelId}`,
      `  思考强度：${session.effort}`,
      `  权限模式：${session.permissions}`,
      `  消息记录数：${records.length}`,
      `  当前节点：${session.store.currentLeafId() ?? "（空）"}`,
      `  会话文件：${session.store.file}`,
    ];
    return lines.join("\n");
  }

  private commandRename(session: AcpSessionState, args: string): string {
    const title = args.trim();
    if (title.length === 0) return "用法：/rename <新的会话标题>";
    try {
      session.store.setTitle(title);
    } catch (error) {
      return `重命名失败：${errorMessage(error)}`;
    }
    this.#sessionUpdate(session.id, { sessionUpdate: "session_info_update", title });
    return `会话标题已改为：${title}。`;
  }

  private commandSettings(session: AcpSessionState, args: string): string {
    if (args.length > 0) return "用法：/settings（查看当前可见设置，不接受参数）。";
    const paths = sonarPathsFromHome(this.sonarHome);
    const modelConfig = this.config.models[session.modelId];
    const statuses = session.mcpManager?.statuses ?? [];
    const mcpSummary =
      statuses.length === 0
        ? "（未配置）"
        : `${statuses.length} 个（已连接 ${statuses.filter((s) => s.status === "connected").length}，错误 ${statuses.filter((s) => s.status === "error").length}）`;
    return [
      "当前可见设置：",
      `  模型：${session.modelId}`,
      `  思考强度：${session.effort}`,
      `  权限模式：${session.permissions}`,
      `  上下文窗口：${modelConfig?.contextWindow !== undefined ? `${formatTokenCount(modelConfig.contextWindow)}（${modelConfig.contextWindow} tokens）` : "（未配置）"}`,
      `  工作目录：${session.cwd}`,
      `  SONAR_HOME：${this.sonarHome}`,
      `  配置文件：${paths.configFile}`,
      `  MCP 服务器：${mcpSummary}`,
      `  会话 ID：${session.id}`,
    ].join("\n");
  }

  private commandSystem(session: AcpSessionState, args: string): string {
    if (args.length > 0) return "用法：/system（查看实际发送的 system 原文，不接受参数）。";
    const info = this.resolveSystemSafe(session);
    if (info.error !== undefined) return `读取 SYSTEM 失败：${info.error}`;
    if (info.source === undefined) return "未配置 SYSTEM：项目与全局都没有 SYSTEM.md。";
    if (info.source.content.length === 0) return `SYSTEM.md 为空：${info.source.path}`;
    return `SYSTEM 来源：${info.source.path}\n\n${info.source.content}`;
  }

  private commandSkills(session: AcpSessionState, args: string): string {
    const target = args.trim();
    if (target.length > 0 && /\s/.test(target)) {
      return "用法：/skills [技能名]（技能名不能包含空白）。";
    }
    if (target.length > 0) {
      const loaded = loadSkill({ cwd: session.cwd, sonarHome: this.sonarHome, name: target });
      if (!loaded.ok) return loaded.error;
      const scope = loaded.skill.scope === "project" ? "项目" : "全局";
      return `技能：${loaded.skill.name}（${scope}）\n路径：${loaded.skill.path}\n\n${loaded.content}`;
    }
    const discovery = discoverSkills({ cwd: session.cwd, sonarHome: this.sonarHome });
    const lines: string[] = [];
    if (discovery.skills.length === 0) {
      const roots = skillRootPaths({ cwd: session.cwd, sonarHome: this.sonarHome });
      lines.push("当前未发现任何技能。");
      lines.push(`项目技能目录：${roots.project}`);
      lines.push(`全局技能目录：${roots.global}`);
    } else {
      const projectCount = discovery.skills.filter((skill) => skill.scope === "project").length;
      const globalCount = discovery.skills.length - projectCount;
      lines.push(`已发现技能（共 ${discovery.skills.length} 个：项目 ${projectCount}，全局 ${globalCount}）：`);
      for (const skill of discovery.skills) {
        const scope = skill.scope === "project" ? "项目" : "全局";
        lines.push(`  ${skill.name}（${scope}）：${skill.description}`);
      }
    }
    if (discovery.diagnostics.length > 0) {
      lines.push(`技能诊断（${discovery.diagnostics.length} 条）：`);
      for (const item of discovery.diagnostics) lines.push(`  ${item.message}`);
    }
    return lines.join("\n");
  }

  private commandMcp(session: AcpSessionState, args: string): string {
    if (args.length > 0) return "用法：/mcp（查看 MCP 服务器状态，不接受参数）。";
    const statuses = session.mcpManager?.statuses ?? [];
    if (statuses.length === 0) return "当前没有配置或连接 MCP 服务器。";
    const lines = [`MCP 服务器（共 ${statuses.length} 个）：`];
    for (const status of statuses) {
      if (status.status === "connected") {
        lines.push(`  ${status.name}（${status.type}）：已连接，发现 ${status.toolCount} 个工具`);
      } else {
        lines.push(`  ${status.name}（${status.type}）：错误，${status.error ?? "连接失败"}`);
      }
    }
    return lines.join("\n");
  }

  // ─── 关闭：取消活跃回合、释放 MCP ───────────────────────────────────────

  async shutdown(): Promise<void> {
    const pending: Promise<void>[] = [];
    for (const session of this.sessions.values()) {
      const turn = session.activeTurn;
      if (turn !== undefined) {
        if (!turn.controller.signal.aborted) turn.controller.abort();
        pending.push(turn.done);
      }
    }
    if (pending.length > 0) {
      let timer: ReturnType<typeof setTimeout> | undefined;
      const timeout = new Promise<void>((resolve) => {
        timer = setTimeout(resolve, 1500);
        timer.unref?.();
      });
      await Promise.race([Promise.allSettled(pending), timeout]);
      if (timer !== undefined) clearTimeout(timer);
    }
    const closing: Promise<void>[] = [];
    for (const session of this.sessions.values()) {
      if (session.mcpManager !== undefined) {
        closing.push(session.mcpManager.close().catch(() => {}));
      }
    }
    await Promise.allSettled(closing);
    this.sessions.clear();
  }
}

// ---------------------------------------------------------------------------
// prompt 内容提取（基线：text + resource_link）
// ---------------------------------------------------------------------------

/** 提取 ACP prompt ContentBlock[] 的文本（text 直接取；resource_link 渲染为引用行）。 */
export function extractPromptText(prompt: unknown): string {
  if (!Array.isArray(prompt)) {
    throw invalidParams("session/prompt 的 prompt 必须是内容块数组。");
  }
  if (prompt.length === 0) {
    throw invalidParams("session/prompt 的 prompt 不能为空数组。");
  }
  const parts: string[] = [];
  prompt.forEach((block, index) => {
    const at = `prompt[${index}]`;
    if (!isPlainObject(block)) throw invalidParams(`${at} 必须是内容块对象。`);
    const type = block["type"];
    if (type === "text") {
      const text = block["text"];
      if (typeof text !== "string") throw invalidParams(`${at}.text 必须是字符串。`);
      parts.push(text);
      return;
    }
    if (type === "resource_link") {
      const uri = block["uri"];
      if (typeof uri !== "string" || uri.trim().length === 0) {
        throw invalidParams(`${at}.uri 必须是非空字符串。`);
      }
      const name = block["name"];
      const title = block["title"];
      const description = block["description"];
      const label = typeof name === "string" && name.length > 0
        ? name
        : typeof title === "string" && title.length > 0
          ? title
          : uri;
      const note = typeof description === "string" && description.length > 0 ? `（${description}）` : "";
      parts.push(`引用资源：${label}${note}（${uri}）`);
      return;
    }
    throw invalidParams(
      `${at} 的内容块类型不受支持：${JSON.stringify(type)}（当前仅支持 text 与 resource_link）。`,
    );
  });
  const text = parts.join("\n");
  if (text.trim().length === 0) {
    throw invalidParams("session/prompt 的提示词不能为空：至少需要一个非空 text 内容块。");
  }
  return text;
}
