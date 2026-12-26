/**
 * CLI 主逻辑（可注入 IO 便于测试；真实入口在 main.ts）。
 *
 * 数据零暗门：这里不检查版本、不联网拉取、不自动安装任何东西。
 */
import {
  connectMcpServers,
  createBuiltinTools,
  latestSessionSummary,
  loadSession,
  type McpManager,
  PromptError,
  resolveSystemPrompt,
  runTurn,
  SessionError,
  SessionStore,
} from "@sonar/core";
import type { AgentEvent, ToolApprover } from "@sonar/core";
import type { ChatProvider } from "@sonar/ai";
import {
  ConfigError,
  fixConfigPermissions,
  loadConfig,
  sonarPaths,
  type Env,
  type FixConfigPermissionsResult,
  type ResolvedSonarConfig,
} from "./config.ts";
import { HELP_TEXT } from "./help.ts";
import { runSonarTui } from "@sonar/tui";
import { createProviderFromConfig, RuntimeSetupError } from "./provider.ts";
import { BootstrapError, ensureDefaultSystem, type EnsureDefaultSystemResult } from "./system.ts";
import { AcpServer } from "./acp.ts";

/**
 * 按 config.mcp.servers 连接所有 MCP 服务器（无配置或空配置返回 undefined，行为与之前一致）。
 * 单个 server 连接失败只体现为该 server 的 error 状态，不抛异常、不阻止声呐启动。
 */
async function connectMcpFromConfig(
  config: ResolvedSonarConfig,
  cwd: string,
): Promise<McpManager | undefined> {
  const servers = config.mcp?.servers;
  if (servers === undefined || Object.keys(servers).length === 0) return undefined;
  return connectMcpServers(servers, { cwd });
}

export interface CliIO {
  stdout: (text: string) => void;
  stderr: (text: string) => void;
  env: Env;
  /** 可选：交互终端判定（缺省读 process.stdin / process.stdout 的 isTTY；便于单测注入）。 */
  stdinIsTTY?: boolean;
  stdoutIsTTY?: boolean;
}

export const EXIT_OK = 0;
export const EXIT_FAILURE = 1;
export const EXIT_USAGE = 2;

function defaultIO(): CliIO {
  return {
    stdout: (text) => {
      process.stdout.write(text);
    },
    stderr: (text) => {
      process.stderr.write(text);
    },
    env: process.env,
  };
}

/** stdin 与 stdout 都是交互终端时才打开 TUI（否则保持非 TTY 就绪摘要）。 */
function isInteractiveTTY(io: CliIO): boolean {
  const stdinTTY = io.stdinIsTTY ?? process.stdin.isTTY === true;
  const stdoutTTY = io.stdoutIsTTY ?? process.stdout.isTTY === true;
  return stdinTTY && stdoutTTY;
}

/**
 * 是否请求帮助：`--help` / `-h` 作为独立选项出现时才算；
 * `-p` / `--print` 的取值是提示词，即使值是 "--help" 也不能当选项。
 */
export function isHelpRequest(argv: readonly string[]): boolean {
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === undefined) continue;
    if (arg === "-p" || arg === "--print") {
      index += 1; // 跳过 -p 的取值
      continue;
    }
    if (arg === "--help" || arg === "-h") return true;
  }
  return false;
}

/** 已知的启动期错误 → 打印中文消息并给出退出码；未知错误返回 undefined 交给调用方抛出。 */
function reportKnownFailure(error: unknown, io: CliIO): number | undefined {
  if (
    error instanceof ConfigError ||
    error instanceof BootstrapError ||
    error instanceof RuntimeSetupError ||
    error instanceof SessionError ||
    error instanceof PromptError
  ) {
    io.stderr(`${error.message}\n`);
    return EXIT_FAILURE;
  }
  return undefined;
}

const ARG_SUPPORT_HINT =
  "当前版本支持 --help / -h、-p / --print、--json、--resume [会话 ID]、--fix-permissions 与 acp 子命令；运行 sonar --help 查看用法。";
const PROMPT_USAGE = '例如：sonar -p "读一下 README 并总结"';
/** 非交互 `-p` 模式遇到 permissions=ask：无法弹确认卡片，自动拒绝并跳过该工具（不挂死）。 */
export const PRINT_MODE_ASK_DENIED_CONTENT =
  "当前为非交互模式（-p），权限模式为 ask，无法弹出确认卡片；已跳过该工具。";
/** 这些是模式选项：`-p` 后面紧跟它们说明提示词缺失，而不是把选项当提示词发出去。 */
const MODE_OPTION_TOKENS: readonly string[] = ["--json", "-p", "--print", "--resume", "--fix-permissions"];

/** `--resume` 参数：sessionId 缺省表示恢复最近更新的会话。 */
export interface ResumeArg {
  readonly sessionId?: string;
}

type ParsedArgs =
  | { ok: true; mode: "default"; resume?: ResumeArg }
  | { ok: true; mode: "print"; prompt: string; json: boolean; resume?: ResumeArg }
  | { ok: true; mode: "acp" }
  | { ok: true; mode: "fix-permissions" }
  | { ok: false; exitCode: number; message: string };

function usageFailure(message: string): ParsedArgs {
  return { ok: false, exitCode: EXIT_USAGE, message };
}

/**
 * 解析命令行参数：
 * - 无参数 → 默认摘要/交互模式；
 * - `-p` / `--print <提示词>`（可与 `--json` 任意顺序组合）→ 一次性回合；
 * - `--resume [会话 ID]`（`--resume=<id>` 亦可）→ 恢复旧会话当前分支接着聊
 *   （缺省 id 恢复当前项目最近更新的会话；可与 -p/--json 组合）；
 * - `--fix-permissions`（单独使用）→ 检查 config.json：含明文 apiKey 且权限过宽时收紧为 0600；
 * - 未知参数 / 缺提示词 / `--json` 单独出现 / `--resume` 重复 → 用法错误（退出码 2）。
 */
export function parseCliArgs(argv: readonly string[]): ParsedArgs {
  if (argv.length === 0) return { ok: true, mode: "default" };

  // 凭据文件权限修复入口：只单独使用（帮助已由 isHelpRequest 在更前面统一处理）。
  if (argv[0] === "--fix-permissions") {
    if (argv.length === 1) return { ok: true, mode: "fix-permissions" };
    return usageFailure(
      `参数 --fix-permissions 不接受额外参数：${argv.slice(1).join(" ")}\n${ARG_SUPPORT_HINT}\n`,
    );
  }

  // 子命令：`sonar acp`（不接受额外参数；帮助已由 isHelpRequest 在更前面统一处理）。
  if (argv[0] === "acp") {
    if (argv.length === 1) return { ok: true, mode: "acp" };
    return usageFailure(
      `子命令 acp 不接受额外参数：${argv.slice(1).join(" ")}\n${ARG_SUPPORT_HINT}\n`,
    );
  }

  let printRequested = false;
  let prompt: string | undefined;
  let json = false;
  let resume: ResumeArg | undefined;
  let resumeSeen = false;
  const unknown: string[] = [];

  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index] as string;
    if (arg === "-p" || arg === "--print") {
      if (printRequested) {
        return usageFailure(`参数 ${arg} 重复出现，-p / --print 只能指定一次。\n${ARG_SUPPORT_HINT}\n`);
      }
      printRequested = true;
      const next = argv[index + 1];
      if (next === undefined || MODE_OPTION_TOKENS.includes(next)) {
        return usageFailure(`参数 -p / --print 需要一个提示词。${PROMPT_USAGE}\n${ARG_SUPPORT_HINT}\n`);
      }
      prompt = next;
      index += 1;
    } else if (arg === "--json") {
      json = true;
    } else if (arg === "--resume" || arg.startsWith("--resume=")) {
      if (resumeSeen) {
        return usageFailure(`参数 --resume 重复出现，--resume 只能指定一次。\n${ARG_SUPPORT_HINT}\n`);
      }
      resumeSeen = true;
      let value: string | undefined;
      if (arg.startsWith("--resume=")) {
        value = arg.slice("--resume=".length);
      } else {
        const next = argv[index + 1];
        if (next !== undefined && !next.startsWith("-") && !MODE_OPTION_TOKENS.includes(next)) {
          value = next;
          index += 1;
        }
      }
      if (value !== undefined) {
        if (value.trim().length === 0) {
          return usageFailure(`参数 --resume 的会话 id 不能为空。\n${ARG_SUPPORT_HINT}\n`);
        }
        resume = { sessionId: value };
      } else {
        resume = {};
      }
    } else {
      unknown.push(arg);
    }
  }

  if (unknown.length > 0) {
    return usageFailure(`未识别的参数：${unknown.join(" ")}\n${ARG_SUPPORT_HINT}\n`);
  }
  if (!printRequested) {
    if (json) {
      return usageFailure(`参数 --json 需要与 -p / --print 一起使用。\n${ARG_SUPPORT_HINT}\n`);
    }
    return resume === undefined ? { ok: true, mode: "default" } : { ok: true, mode: "default", resume };
  }
  if (prompt === undefined || prompt.trim().length === 0) {
    return usageFailure(`提示词不能为空。${PROMPT_USAGE}\n${ARG_SUPPORT_HINT}\n`);
  }
  const result: { ok: true; mode: "print"; prompt: string; json: boolean; resume?: ResumeArg } = {
    ok: true,
    mode: "print",
    prompt,
    json,
  };
  return resume === undefined ? result : { ...result, resume };
}

/**
 * 创建或恢复 CLI 使用的会话存储：
 * - 无 `--resume` → 新建会话（旧文件不动）；
 * - `--resume <id>` → loadSession 读入既有树并验证（不存在/非法/坏文件抛中文 SessionError）；
 * - `--resume`（无 id）→ 恢复当前项目最近更新的会话；没有可恢复会话时中文报错退出 1。
 */
function resolveCliSession(
  io: CliIO,
  paths: ReturnType<typeof sonarPaths>,
  cwd: string,
  resume: ResumeArg | undefined,
): { ok: true; session: SessionStore } | { ok: false; exitCode: number } {
  if (resume === undefined) {
    try {
      return { ok: true, session: new SessionStore({ dataDir: paths.dataDir, cwd }) };
    } catch (error) {
      const failure = reportKnownFailure(error, io);
      if (failure !== undefined) return { ok: false, exitCode: failure };
      throw error;
    }
  }
  try {
    const sessionId =
      resume.sessionId !== undefined
        ? resume.sessionId
        : (() => {
            const latest = latestSessionSummary({ dataDir: paths.dataDir, cwd });
            return latest?.id;
          })();
    if (sessionId === undefined) {
      io.stderr("当前项目还没有可恢复的会话；请先运行一次对话，或使用 sonar -p \"…\" 新建会话。\n");
      return { ok: false, exitCode: EXIT_FAILURE };
    }
    return { ok: true, session: loadSession({ dataDir: paths.dataDir, cwd, sessionId }) };
  } catch (error) {
    const failure = reportKnownFailure(error, io);
    if (failure !== undefined) return { ok: false, exitCode: failure };
    throw error;
  }
}

function bootstrapAndLoadConfig(io: CliIO, paths: ReturnType<typeof sonarPaths>): {
  ok: true;
  config: ResolvedSonarConfig;
  system: EnsureDefaultSystemResult;
} | { ok: false; exitCode: number } {
  // 先完成开箱初始化：即使配置还没写好，首次运行也应落下默认 SYSTEM.md。
  let system: EnsureDefaultSystemResult;
  try {
    system = ensureDefaultSystem(paths.home);
  } catch (error) {
    const failure = reportKnownFailure(error, io);
    if (failure !== undefined) return { ok: false, exitCode: failure };
    throw error;
  }

  let config: ResolvedSonarConfig;
  try {
    config = loadConfig(paths.home);
  } catch (error) {
    const failure = reportKnownFailure(error, io);
    if (failure !== undefined) return { ok: false, exitCode: failure };
    throw error;
  }
  return { ok: true, config, system };
}

/**
 * 无参数模式：
 * - 交互终端（stdin/stdout 都是 TTY）：装配 provider / 内置工具 / 会话存储后打开全屏中文 TUI，退出码 0；
 * - 非 TTY（管道/脚本）：保持原有中文就绪摘要输出，便于脚本消费且不破坏既有 CLI 契约。
 */
async function runDefaultMode(io: CliIO, resume?: ResumeArg): Promise<number> {
  const paths = sonarPaths(io.env);
  const loaded = bootstrapAndLoadConfig(io, paths);
  if (!loaded.ok) return loaded.exitCode;
  const { config, system } = loaded;
  const cwd = process.cwd();

  // 指定 --resume 时先解析旧会话（不存在/非法/坏文件 → 中文报错退出 1，不打开 TUI、不打印就绪摘要）。
  let resumedSession: SessionStore | undefined;
  if (resume !== undefined) {
    const resolved = resolveCliSession(io, paths, cwd, resume);
    if (!resolved.ok) return resolved.exitCode;
    resumedSession = resolved.session;
  }

  if (isInteractiveTTY(io)) {
    let mcpManager: McpManager | undefined;
    try {
      const resolved = createProviderFromConfig(config, io.env);
      const session = resumedSession ?? new SessionStore({ dataDir: paths.dataDir, cwd });
      const contextWindow = config.models[resolved.model]?.contextWindow;
      mcpManager = await connectMcpFromConfig(config, cwd);
      const tools =
        mcpManager === undefined ? createBuiltinTools() : [...createBuiltinTools(), ...mcpManager.tools];
      return await runSonarTui({
        cwd,
        env: io.env,
        model: resolved.model,
        provider: resolved.provider,
        tools,
        ...(mcpManager !== undefined ? { mcp: mcpManager } : {}),
        session,
        permissions: config.permissions,
        models: Object.keys(config.models),
        // `/model <id>`：按 config 重新装配 provider（缺凭据/未知协议抛中文错误，由 TUI 展示不崩）。
        switchModel: (modelId) => {
          const switched = createProviderFromConfig({ ...config, model: modelId }, io.env);
          const nextWindow = config.models[modelId]?.contextWindow;
          return { provider: switched.provider, ...(nextWindow !== undefined ? { contextWindow: nextWindow } : {}) };
        },
        ...(contextWindow !== undefined ? { contextWindow } : {}),
      });
    } catch (error) {
      const failure = reportKnownFailure(error, io);
      if (failure !== undefined) return failure;
      throw error;
    } finally {
      if (mcpManager !== undefined) await mcpManager.close();
    }
  }

  const lines = [
    "声呐（sonar）已就绪。",
    `配置文件：${paths.configFile}`,
    `权限模式：${config.permissions}`,
    config.model !== undefined
      ? `当前模型：${config.model}`
      : "当前模型：未指定（可在 config.json 的 model 字段中配置）",
    `系统提示词：${system.path}${system.created ? "（首次运行，已写入默认英文 SYSTEM）" : "（已存在，未改动）"}`,
    ...(resumedSession !== undefined
      ? [`恢复会话：${resumedSession.id}（${resumedSession.list().length} 条消息）`]
      : []),
    "在交互终端中无参数运行 sonar 将打开全屏中文界面；当前非终端输出为就绪摘要（sonar -p \"…\" 仍可用），运行 sonar --help 查看帮助。",
  ];
  io.stdout(`${lines.join("\n")}\n`);
  return EXIT_OK;
}

interface PrintModeOptions {
  prompt: string;
  json: boolean;
  resume?: ResumeArg;
}

/**
 * `-p` 一次性回合模式：
 * - 普通模式：文本增量实时写到 stdout，结束换行；错误到 stderr 并退出 1；
 * - `--json`：stdout 只输出逐行 JSON 事件（不夹杂任何其它文本），错误同时写 stderr 并退出 1。
 */
async function runPrintMode(io: CliIO, options: PrintModeOptions): Promise<number> {
  const paths = sonarPaths(io.env);
  const loaded = bootstrapAndLoadConfig(io, paths);
  if (!loaded.ok) return loaded.exitCode;

  let provider: ChatProvider;
  let modelId: string;
  try {
    const resolved = createProviderFromConfig(loaded.config, io.env);
    provider = resolved.provider;
    modelId = resolved.model;
  } catch (error) {
    const failure = reportKnownFailure(error, io);
    if (failure !== undefined) return failure;
    throw error;
  }

  const cwd = process.cwd();
  const builtinTools = createBuiltinTools();
  // 提示词三层（ticket 07）：system 只来自 SYSTEM.md（项目就近优先，否则全局，否则不发）；
  // AGENTS 由 runTurn 按会话树自动注入（-p 是全新会话，只注入一次）。
  let systemSource: ReturnType<typeof resolveSystemPrompt>;
  try {
    systemSource = resolveSystemPrompt({ cwd, sonarHome: paths.home });
  } catch (error) {
    const failure = reportKnownFailure(error, io);
    if (failure !== undefined) return failure;
    throw error;
  }
  let wroteText = false;
  // ask 模式下非交互终端没有确认通道：自动拒绝（ok=false 的拒绝结果送回模型），绝不挂死或误执行。
  const approveTool: ToolApprover | undefined =
    loaded.config.permissions === "ask"
      ? () => ({ allow: false, content: PRINT_MODE_ASK_DENIED_CONTENT })
      : undefined;

  const resolvedSession = resolveCliSession(io, paths, cwd, options.resume);
  if (!resolvedSession.ok) return resolvedSession.exitCode;
  const session = resolvedSession.session;

  const handleEvent = (event: AgentEvent): number | undefined => {
    if (options.json) {
      io.stdout(`${JSON.stringify(event)}\n`);
      if (event.type === "error") {
        io.stderr(`${event.message}\n`);
        return EXIT_FAILURE;
      }
      return undefined;
    }
    switch (event.type) {
      case "text":
        if (event.delta.length > 0) {
          wroteText = true;
          io.stdout(event.delta);
        }
        return undefined;
      case "done":
        io.stdout("\n");
        return EXIT_OK;
      case "error":
        if (wroteText) io.stdout("\n");
        io.stderr(`${event.message}\n`);
        return EXIT_FAILURE;
      default:
        return undefined;
    }
  };

  let mcpManager: McpManager | undefined;
  try {
    mcpManager = await connectMcpFromConfig(loaded.config, cwd);
    const tools = mcpManager === undefined ? builtinTools : [...builtinTools, ...mcpManager.tools];
    const turnOptions = {
      provider,
      cwd,
      tools,
      session,
      sonarHome: paths.home,
      ...(systemSource !== undefined ? { system: systemSource.content } : {}),
      ...(approveTool !== undefined ? { approveTool } : {}),
      // 上下文窗口来自 config.models[model].contextWindow；缺省不启用自动压缩（也不造假总数）。
      ...(loaded.config.models[modelId]?.contextWindow !== undefined
        ? { contextWindow: loaded.config.models[modelId]!.contextWindow! }
        : {}),
    };
    for await (const event of runTurn(turnOptions, options.prompt)) {
      const finished = handleEvent(event);
      if (finished !== undefined) return finished;
    }
  } catch (error) {
    const failure = reportKnownFailure(error, io);
    if (failure !== undefined) return failure;
    io.stderr(`${error instanceof Error ? error.message : String(error)}\n`);
    return EXIT_FAILURE;
  } finally {
    if (mcpManager !== undefined) await mcpManager.close();
  }
  return EXIT_OK;
}

/**
 * `sonar --fix-permissions`：只处理凭据文件权限——
 * 若 config.json 含明文 apiKey 且权限过宽（group/other 任意位），chmod 0600 后成功退出 0；
 * 不含明文 apiKey（如仅 apiKeyEnv）不改任何文件；已安全 / Windows 跳过均退出 0；
 * 属主不是当前用户则报错退出 1（需属主处理）。不读取 provider/model，也不联网。
 */
function runFixPermissionsMode(io: CliIO): number {
  const paths = sonarPaths(io.env);
  let result: FixConfigPermissionsResult;
  try {
    result = fixConfigPermissions(paths.home);
  } catch (error) {
    const failure = reportKnownFailure(error, io);
    if (failure !== undefined) return failure;
    throw error;
  }
  switch (result.status) {
    case "fixed":
      io.stdout(
        `已将配置文件权限收紧为 ${result.newMode}：${result.path}（原权限 ${result.previousMode} → ${result.newMode}）。\n`,
      );
      return EXIT_OK;
    case "already-safe":
      io.stdout(`配置文件包含明文 apiKey，权限已是 ${result.mode}，无需修改：${result.path}\n`);
      return EXIT_OK;
    case "no-credential":
      io.stdout(
        `配置文件未包含明文 apiKey（仅用 apiKeyEnv 或未配置凭据），不受 0600 检查限制，未修改：${result.path}\n`,
      );
      return EXIT_OK;
    case "skipped-platform":
      io.stdout(`当前平台（Windows）没有 POSIX 权限位，跳过凭据文件权限检查，未修改：${result.path}\n`);
      return EXIT_OK;
    case "cannot-fix-owner":
      io.stderr(
        `无法自动收紧权限：${result.path} 的文件属主（UID ${result.uid}）不是当前用户（UID ${result.euid}），当前权限 ${result.actualMode}。\n` +
          `请由文件属主运行 chmod 600 ${result.path} 并确认属主为当前运行声呐的用户后重试。\n`,
      );
      return EXIT_FAILURE;
  }
}

/**
 * 执行一次 CLI 调用，返回进程退出码。
 *
 * - `--help` / `-h`（优先于一切）：打印中文帮助，退出码 0，不读配置也不写任何文件；
 * - `-p` / `--print "提示词"`（可配 `--json`）：跑一个回合；
 * - `--fix-permissions`：含明文 apiKey 的 config.json 权限过宽时收紧为 0600（只改该文件）；
 * - 未知/非法参数：中文报错，退出码 2，不读配置；
 * - 无参数：首次运行写入默认 SYSTEM → 读取配置 → 终端内打开全屏 TUI，非 TTY 打印就绪摘要，退出码 0。
 */
export async function runCli(argv: readonly string[], ioOverrides: Partial<CliIO> = {}): Promise<number> {
  const io: CliIO = { ...defaultIO(), ...ioOverrides };

  if (isHelpRequest(argv)) {
    io.stdout(HELP_TEXT);
    return EXIT_OK;
  }

  const parsed = parseCliArgs(argv);
  if (!parsed.ok) {
    io.stderr(parsed.message);
    return parsed.exitCode;
  }
  if (parsed.mode === "default") return runDefaultMode(io, parsed.resume);
  if (parsed.mode === "acp") return runAcpMode(io);
  if (parsed.mode === "fix-permissions") return runFixPermissionsMode(io);
  return runPrintMode(io, {
    prompt: parsed.prompt,
    json: parsed.json,
    ...(parsed.resume !== undefined ? { resume: parsed.resume } : {}),
  });
}

/**
 * `sonar acp` 子命令：ACP agent 端（stdio JSON-RPC）。
 *
 * - 启动前按既有流程写入默认 SYSTEM（首次）并加载/校验配置；缺失/非法配置以中文报错退出 1；
 * - 默认模型无法装配 provider（未配置/缺凭据）同样中文报错退出 1（与 -p / TUI 一致）；
 * - stdin 每行一条 JSON-RPC 消息，stdout 只写合法 ACP 消息（含换行）；日志走 stderr；
 * - stdin 关闭后取消活跃回合并关闭 MCP 连接，退出码 0。
 */
async function runAcpMode(io: CliIO): Promise<number> {
  const paths = sonarPaths(io.env);
  const loaded = bootstrapAndLoadConfig(io, paths);
  if (!loaded.ok) return loaded.exitCode;

  try {
    createProviderFromConfig(loaded.config, io.env);
  } catch (error) {
    const failure = reportKnownFailure(error, io);
    if (failure !== undefined) return failure;
    throw error;
  }

  const server = new AcpServer({
    config: loaded.config,
    env: io.env,
    dataDir: paths.dataDir,
    sonarHome: paths.home,
    writeLine: (line) => {
      io.stdout(`${line}\n`);
    },
    log: (text) => {
      io.stderr(text);
    },
  });
  try {
    await server.run(process.stdin as unknown as AsyncIterable<Uint8Array | string>);
  } catch (error) {
    const failure = reportKnownFailure(error, io);
    if (failure !== undefined) return failure;
    io.stderr(`${error instanceof Error ? error.message : String(error)}\n`);
    return EXIT_FAILURE;
  }
  return EXIT_OK;
}
