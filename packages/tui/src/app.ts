/**
 * 声呐全屏中文界面（ticket 03 骨架 + ticket 04 聊天接线）。
 *
 * 建立在 fork 进来的 pi-tui 终端渲染路径上：
 * - 主题：omp `titanium`（`theme/data/defaults.json` 原数据，经 `loadThemeSync` 解析）；
 * - 布局：main 区 = 品牌区 + transcript 消息块（用户消息 / 流式 Markdown / 可折叠思考块 /
 *   工具卡 / 提示行）；dock = 状态行 + 输入框；
 * - 引擎：提交消息走 `runTurn`（配置的 provider/model、内置工具、`SessionStore` 落盘），
 *   事件流边收边画；Esc 通过 `AbortSignal` 中断当前回合，回到输入可继续下一轮；
 * - 交互：Ctrl+O 折叠/展开思考块与工具卡输出；输入框复用 fork 的 `input` widget；
 * - 文案：全部来自 `copy.zh.ts` 的 `SONAR_ZH_COPY`；
 * - 全屏：`screen: () => "fullscreen"` 走 alternate screen，光标与整屏由 TermBackend/FrameWriter 管理。
 *
 * ticket 05 追加：6 个内置工具接入、权限两档（默认 full-access；ask 下工具执行前 inline y/N
 * 确认卡片，`/permissions` 文本命令切换）、`!命令` 直跑（exec-run 卡片，不经模型）、
 * Ctrl+C 语义（回合中中断当前回合；非运行态双击退出）。
 *
 * 本票不做 slash 浮层（仅 `/permissions` 这一条文本命令）；MCP/compact/session tree 见后续票
 * （ticket 11 起 `/skills` 已实现：列出发现到的技能，可带名称查看 SKILL.md 全文与路径；
 * ticket 12 起 `/mcp` 已实现：列出 MCP 服务器真实连接状态，`/tools` 显示 MCP 工具及来源）。
 */
import { mkdirSync, statSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { EFFORT_LEVELS, type ChatProvider, type EffortLevel } from "@sonar/ai";
import {
  compactSession,
  createBuiltinTools,
  discoverSkills,
  formatTokenCount,
  isValidPersonaName,
  listSessions,
  loadSkill,
  loadSession,
  normalizeContextWindow,
  personaLabel,
  projectSlug,
  reloadPersonaInjection,
  resolveContextStatus,
  resolvePersona,
  resolveSonarHome,
  resolveSystemPrompt,
  runBashCommand,
  runTurn,
  SessionStore,
  SKILL_TOOL_DESCRIPTION,
  SKILL_TOOL_NAME,
  skillRootPaths,
  summarizeUsage,
} from "@sonar/core";
import type { AgentEvent, McpManager, ToolApprovalRequest, ToolDefinition } from "@sonar/core";
import {
  createApprovalNode,
  createApprovalState,
  createAssistantNode,
  createAssistantState,
  createExecRunNode,
  createExecRunState,
  createInjectionNode,
  createNoticeNode,
  createSystemOutputNode,
  createThinkingNode,
  createThinkingState,
  createToolNode,
  createToolState,
  createUserMessageNode,
  type ApprovalState,
  type ApprovalStatus,
  type AssistantState,
  type ExecRunState,
  type InjectionState,
  type ThinkingState,
  type ToolState,
} from "./chat.ts";
import { SONAR_ZH_COPY } from "./copy.zh.ts";
import { copyTextToClipboard, type ClipboardResult } from "./clipboard.ts";
import { startHost, type Host } from "./host.ts";
import { buildSessionExportMarkdown, findLastAssistantReply, formatSessionTreeLines } from "./session-ui.ts";
import { UiNode } from "./node.ts";
import { signal } from "./reactive.ts";
import { createSurface, type Surface } from "./surface.ts";
import type { KeyEvent, TextEdit } from "./events.ts";
import { loadThemeSync } from "./theme/loader.ts";
import type { Theme } from "./theme/contract.ts";
import type { SymbolPreset } from "./theme/schema.ts";
import { padTo, truncate, visibleWidth } from "./text/width.ts";
import { shortenHome, singleLine, stripControl } from "./text/sanitize.ts";
import {
  createSlashPaletteNode,
  filterSlashCommands,
  parseSlashInput,
  SLASH_COMMANDS,
  type ParsedSlashInput,
  type SlashCommandDef,
} from "./slash.ts";

/** 环境（默认进程 env；测试可注入）。 */
export type SonarTuiEnv = Readonly<Record<string, string | undefined>>;

/** 空闲态双击 Ctrl+C 退出的时间窗（毫秒）。 */
const CTRL_C_EXIT_WINDOW_MS = 2_000;

/** 权限模式（与 config.json 的 permissions 两档一致；默认 full-access）。 */
export type TuiPermissionMode = "full-access" | "ask";

export interface SonarTuiOptions {
  /** 状态行显示的工作目录，默认 `process.cwd()`。 */
  readonly cwd?: string;
  /** 已配置的模型名（来自 config）；未配置时显示文案里的「未配置」。 */
  readonly model?: string;
  readonly env?: SonarTuiEnv;
  /** 已装配的模型 provider（CLI 用 config/env 创建）；缺省时提交消息只提示未配置。 */
  readonly provider?: ChatProvider;
  /** 可用工具；缺省为 6 个内置工具（read / write / edit / bash / glob / grep）。 */
  readonly tools?: readonly ToolDefinition[];
  /** 可选：已连接的 MCP 服务器管理器（CLI 按 config.mcp.servers 连接后传入；工具已并入 tools）。 */
  readonly mcp?: McpManager;
  /** 会话落盘存储（CLI 传入；同一 TUI 进程内多回合共用一条链）。 */
  readonly session?: SessionStore;
  /** 权限模式（来自 config.json，缺省 full-access：直接执行工具，不弹确认）。 */
  readonly permissions?: TuiPermissionMode;
  /** 模型上下文窗口（config.models[model].contextWindow）；缺省只显示估算用量、不启用自动压缩。 */
  readonly contextWindow?: number;
  /** 可选：`/copy` 注入测试用的剪贴板写入器（缺省走平台命令 → OSC 52）。 */
  readonly clipboard?: (text: string) => ClipboardResult;
  /** 可选：可用模型 id 列表（来自 config.models；`/model` 列表用）。 */
  readonly models?: readonly string[];
  /**
   * 可选：切换模型（CLI 用 config 重建 provider，把错误以中文抛出）。
   * TUI 捕获异常并展示中文提示，不崩溃；成功后下一请求即用新 provider/model。
   */
  readonly switchModel?: (modelId: string) => { readonly provider: ChatProvider; readonly contextWindow?: number };
  /** 可选：初始思考强度（默认 off，不向 provider 发送额外字段）。 */
  readonly effort?: EffortLevel;
}

/** 一个运行中的声呐 TUI（便于测试/嵌入控制）。 */
export interface SonarTuiApp {
  readonly host: Host;
  readonly surface: Surface;
  /** 等待用户退出（Ctrl+C / Ctrl+Q），返回退出码。 */
  waitForExit(): Promise<number>;
  /** 主动关闭并恢复终端（幂等）。 */
  stop(code?: number): Promise<void>;
}

/**
 * 符号集选择（TUI-REPLICA-SPEC §0-4）：默认 nerd；`SONAR_SYMBOLS=unicode`
 * 走 unicode 子集，`ascii` 也可显式指定。
 *
 * 注：非 Nerd Font 终端的自动能力探测尚未实现（只按 env 切换），按 04 的接口债处理。
 */
export function resolveSymbolPreset(env: SonarTuiEnv): SymbolPreset {
  const raw = env.SONAR_SYMBOLS?.trim().toLowerCase();
  if (raw === "unicode" || raw === "ascii" || raw === "nerd") return raw;
  return "nerd";
}

/** 品牌锁定：声呐 glyph + 中文名（品牌区与状态行共用，避免两处拼接漂移）。 */
function brandLabel(theme: Theme, strong = false): string {
  const copy = SONAR_ZH_COPY;
  const text = `${copy.brand.glyph} ${copy.brand.name}`;
  return strong ? theme.style("accent strong", text) : theme.style("accent", text);
}

function paintBrand(theme: Theme, width: number): readonly string[] {
  const title = brandLabel(theme, true);
  const tagline = theme.fg("muted", SONAR_ZH_COPY.brand.tagline);
  return [title, tagline].map(row => truncate(row, width, theme.symbols.ellipsis));
}

function statusSeparator(theme: Theme): string {
  return theme.symbols.symbol("sep.powerlineThinLeft");
}

/** 思考强度 → 主题色 token（状态行、composer 边框共用）。 */
function effortColorToken(effort: EffortLevel): string {
  switch (effort) {
    case "off":
      return "thinkingOff";
    case "low":
      return "thinkingLow";
    case "medium":
      return "thinkingMedium";
    case "high":
      return "thinkingHigh";
  }
}

/** 当前工作目录的 git 信息（非 git 目录返回 undefined，状态行不显示 git 段）。 */
interface GitInfo {
  readonly branch: string;
  readonly dirty: boolean;
  readonly root: string;
}

function readGitInfo(cwd: string): GitInfo | undefined {
  try {
    const top = spawnSync("git", ["-C", cwd, "rev-parse", "--show-toplevel"], {
      encoding: "utf8",
      timeout: 1000,
    });
    if (top.error !== undefined || top.status !== 0) return undefined;
    const root = top.stdout.trim();
    if (root.length === 0) return undefined;
    const branch = spawnSync("git", ["-C", cwd, "rev-parse", "--abbrev-ref", "HEAD"], {
      encoding: "utf8",
      timeout: 1000,
    });
    if (branch.error !== undefined || branch.status !== 0) return undefined;
    const name = branch.stdout.trim();
    if (name.length === 0) return undefined;
    const status = spawnSync("git", ["-C", cwd, "status", "--porcelain"], {
      encoding: "utf8",
      timeout: 1000,
    });
    const dirty = status.error === undefined && status.status === 0 && status.stdout.trim().length > 0;
    return { branch: name, dirty, root };
  } catch {
    return undefined;
  }
}

/** 状态行右侧上下文用量的展示信息（文本来自 copy.zh；warn 为可选警示色）。 */
export interface StatusContextDisplay {
  readonly text: string;
  readonly warn: boolean;
}

/** 状态行左侧的扩展字段（ticket 10：effort / git / cost）。 */
export interface StatusExtras {
  readonly effort: EffortLevel;
  readonly git?: GitInfo;
  /** 累计用量（token；0/undefined 时不显示该段）。 */
  readonly costTokens?: number;
}

/**
 * 状态行（TUI-REPLICA-SPEC §0-1/§3.3）：
 * `brand ⟩ model ⟩ effort ⟩ path(含 ↳ activeRepoRoot) ⟩ git ⟩ cost ⟩ [gauge] ⟩ 右组 session_name`。
 *
 * 窄终端按优先级降级（先保上下文用量完整不截断）：完整 → 去路径 → 去模型/会话名 →
 * 只留品牌 + 上下文用量；只有宽度连「品牌 + 上下文」都放不下时才截断（兜底）。
 */
export function paintStatus(
  theme: Theme,
  width: number,
  cwd: string,
  model: string | undefined,
  sessionName: string,
  contextDisplay: StatusContextDisplay,
  extras: StatusExtras,
): readonly string[] {
  const copy = SONAR_ZH_COPY;
  const join = ` ${theme.fg("statusLineSep", statusSeparator(theme))} `;
  const brand = brandLabel(theme);
  const modelText = `${theme.fg("muted", copy.status.modelLabel)} ${theme.fg(
    "statusLineModel",
    model ?? copy.status.modelUnset,
  )}`;
  const effortText = `${theme.fg("muted", copy.status.effortLabel)} ${theme.fg(
    effortColorToken(extras.effort),
    extras.effort,
  )}`;
  const repoRootSuffix =
    extras.git !== undefined && resolve(extras.git.root) !== resolve(cwd) ? ` ↳ ${shortenHome(extras.git.root)}` : "";
  const pathText = theme.fg("statusLinePath", `${shortenHome(cwd)}${repoRootSuffix}`);
  const gitText =
    extras.git === undefined
      ? undefined
      : theme.fg(
          extras.git.dirty ? "statusLineGitDirty" : "statusLineGitClean",
          `${extras.git.dirty ? copy.git.dirtyMark : ""}${extras.git.branch}`,
        );
  const costText =
    extras.costTokens !== undefined && extras.costTokens > 0
      ? theme.fg("statusLineCost", `${copy.status.costLabel} ${formatTokenCount(extras.costTokens)}`)
      : undefined;
  const contextText = theme.fg(
    contextDisplay.warn ? "warning" : "statusLineContext",
    contextDisplay.text,
  );
  const sessionText = theme.fg("statusLineContext", sessionName);
  const leftVariants: readonly (readonly string[])[] = [
    [
      brand,
      modelText,
      effortText,
      pathText,
      ...(gitText !== undefined ? [gitText] : []),
      ...(costText !== undefined ? [costText] : []),
    ],
    [brand, modelText, effortText, pathText],
    [brand, modelText, effortText],
    [brand, modelText],
    [brand],
  ];
  const rightVariants: readonly (readonly string[])[] = [
    [contextText, sessionText],
    [contextText],
  ];
  for (const leftParts of leftVariants) {
    for (const rightParts of rightVariants) {
      const left = leftParts.join(join);
      const right = rightParts.join(join);
      const total = visibleWidth(left) + 1 + visibleWidth(right);
      if (total <= width) {
        const gap = Math.max(1, width - visibleWidth(left) - visibleWidth(right));
        const row = `${left}${" ".repeat(gap)}${right}`;
        return [theme.bg("statusLineBg", padTo(row, width))];
      }
    }
  }
  // 极端窄屏兜底：尽量保留上下文用量文本（截断是最后手段）。
  if (visibleWidth(contextText) <= width) {
    return [theme.bg("statusLineBg", padTo(contextText, width))];
  }
  const fallback = truncate(contextText, width, theme.symbols.ellipsis);
  return [theme.bg("statusLineBg", padTo(fallback, width))];
}

function borderRow(theme: Theme, width: number, edge: "top" | "bottom", color = "borderAccent"): string {
  const box = theme.symbols.box;
  const inner = Math.max(0, width - 2);
  const left = edge === "top" ? box.topLeft : box.bottomLeft;
  const right = edge === "top" ? box.topRight : box.bottomRight;
  return theme.fg(color, `${left}${box.horizontal.repeat(inner)}${right}`);
}

function sideBorder(theme: Theme, side: "left" | "right", color = "borderAccent"): string {
  const vertical = theme.symbols.box.vertical;
  const text = side === "left" ? `${vertical}  ` : `  ${vertical}`;
  return theme.fg(color, text);
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * 构建并启动声呐 TUI（全屏 ASCII/中文界面）。
 */
export async function startSonarTui(options: SonarTuiOptions = {}): Promise<SonarTuiApp> {
  const cwd = options.cwd ?? process.cwd();
  const env = options.env ?? process.env;
  const sonarHome = resolveSonarHome(env);
  const copy = SONAR_ZH_COPY;
  const theme = loadThemeSync("titanium", { symbolPreset: resolveSymbolPreset(env) });
  let provider = options.provider;
  const tools = options.tools ?? createBuiltinTools();
  const mcp = options.mcp;
  // `skill` 是由 core 在发现到技能时额外注册的内置工具（见 runTurn），`/tools` 里同样标「内置」。
  const builtinToolNames = new Set([...createBuiltinTools().map((tool) => tool.name), SKILL_TOOL_NAME]);
  let session = options.session;
  const permissionMode = signal<TuiPermissionMode>(options.permissions ?? "full-access");
  /** 当前模型名（`/model` 切换后更新，状态行读这里）。 */
  const currentModel = signal<string | undefined>(options.model);
  /** 思考强度（`/effort` 设置；默认 off 不发送额外字段）。 */
  const effort = signal<EffortLevel>(options.effort ?? "off");
  /** `/model` 列出的可用模型 id（来自 config.models）。 */
  const availableModels: readonly string[] = options.models ?? (options.model !== undefined ? [options.model] : []);
  /** 当前目录的 git 信息（非 git 目录为 undefined）。 */
  let gitInfo: GitInfo | undefined = readGitInfo(cwd);
  const refreshGitInfo = (): void => {
    gitInfo = readGitInfo(cwd);
  };
  /** 无会话存储时（单测嵌入）累计的用量；有会话时从会话分支真实 usage 汇总。 */
  let liveUsageTotal = 0;
  /** 状态行右侧的会话名：有标题显示标题，否则「新会话」。 */
  const statusSessionName = signal<string>(copy.status.sessionName);
  const refreshSessionLabel = (): void => {
    if (session === undefined) {
      statusSessionName.set(copy.status.sessionName);
      return;
    }
    let title: string | undefined;
    try {
      title = session.title();
    } catch {
      title = undefined;
    }
    const safeTitle = title !== undefined ? singleLine(stripControl(title)).trim() : "";
    statusSessionName.set(safeTitle.length > 0 ? safeTitle : copy.status.sessionName);
  };

  /** 模型上下文窗口（config.models[model].contextWindow 归一；`/model` 切换时更新）。 */
  let contextWindow = normalizeContextWindow(options.contextWindow);
  /** 最近一次解析到的 SYSTEM.md 原文（只用于估算 system 分段；每回合开始前刷新）。 */
  let currentSystemContent: string | undefined;
  /** SYSTEM.md 读取失败的原因（不静默吞掉：`/context` 说明估算未计入 system）。 */
  let currentSystemError: string | undefined;
  const refreshSystemCache = (): void => {
    try {
      currentSystemContent = resolveSystemPrompt({ cwd, sonarHome })?.content;
      currentSystemError = undefined;
    } catch (error) {
      currentSystemContent = undefined;
      currentSystemError = errorMessage(error);
    }
  };
  refreshSystemCache();
  /** 状态行右侧的上下文用量（优先真实 usage，其余估算；不截断）。 */
  const statusContext = signal<StatusContextDisplay>({ text: copy.status.contextPending, warn: false });
  /** 状态行 cost/用量段（累计 token；0 时不显示）。 */
  const statusCostTokens = signal<number | undefined>(undefined);
  const refreshStatusContext = (): void => {
    const status = resolveContextStatus({
      branch: session === undefined ? [] : session.currentBranch(),
      ...(currentSystemContent !== undefined ? { system: currentSystemContent } : {}),
      ...(contextWindow !== undefined ? { contextWindow } : {}),
    });
    const used = formatTokenCount(status.usedTokens);
    const text =
      status.contextWindow === undefined
        ? copy.status.contextWithoutWindow(used)
        : copy.status.contextWithWindow(used, formatTokenCount(status.contextWindow), status.percent ?? 0);
    const warn =
      status.thresholdTokens !== undefined
        ? status.usedTokens >= status.thresholdTokens
        : (status.percent ?? 0) >= 80;
    statusContext.set({ text, warn });
    const totalTokens =
      session !== undefined
        ? summarizeUsage({
            branch: session.currentBranch(),
            ...(currentSystemContent !== undefined ? { system: currentSystemContent } : {}),
            ...(contextWindow !== undefined ? { contextWindow } : {}),
          }).total.totalTokens
        : liveUsageTotal;
    statusCostTokens.set(totalTokens > 0 ? totalTokens : undefined);
  };
  refreshStatusContext();

  const draftText = signal("");
  const draftCursor = signal(0);
  const entries = signal<readonly UiNode[]>([]);
  /** Slash 面板状态：打开时浮在状态行上方（不抢输入框焦点）。 */
  const paletteOpen = signal(false);
  const paletteIndex = signal(0);
  /** Esc 关闭面板时记录的文本：继续改字才会重新打开（避免按 Esc 后立刻弹回）。 */
  let paletteDismissedFor: string | undefined;
  /** 输入历史（↑↓ 浏览；记录提交过的原始输入）。 */
  const inputHistory: string[] = [];
  let historyIndex = -1;
  let historyDraft = "";
  /** 当前选定的人设名（项目级；无默认；仅在对话开始时注入一次，/reload 重载）。 */
  let activePersona: string | undefined;
  /** 本回合用户消息在 transcript 中的位置：回合开始前的注入块插在它前面（保持会话顺序）。 */
  let pendingUserIndex = -1;
  /** Ctrl+O 全局展开状态：false = 折叠（默认），true = 展开思考块与工具卡输出。 */
  const expanded = signal(false);
  const busy = signal(false);
  const compacting = signal(false);

  let hostRef: Host | undefined;
  let stopped = false;
  let activeAbort: AbortController | undefined;
  let currentText: AssistantState | undefined;
  let currentThinking: ThinkingState | undefined;
  let toolStates = new Map<string, ToolState>();
  /** ask 模式下正在等待 y/N 的审批卡片（同时只可能有一个工具在等确认）。 */
  let pendingApproval: { finish: (allow: boolean, status: ApprovalStatus) => void; state: ApprovalState } | undefined;
  /** 空闲态首次 Ctrl+C 的时间戳（双击窗口内再按一次才退出）。 */
  let lastIdleCtrlCAt = 0;

  const addEntry = (node: UiNode): void => {
    entries.set([...entries.peek(), node]);
  };

  /** 立刻把待呈现变化画到终端（工具卡「执行中」先落屏，再等工具执行）。 */
  const forcePaint = (): void => {
    const host = hostRef;
    if (host === undefined || stopped) return;
    host.requestFrame();
    host.presentNow();
  };

  /** 更新输入框草稿并按规则开关 slash 面板（Esc 关闭后继续改字会重新打开）。 */
  const applyDraft = (
    text: string,
    cursor: number,
    mode: { readonly historyRecall?: boolean } = {},
  ): void => {
    const previous = draftText.peek();
    draftText.set(text);
    draftCursor.set(cursor);
    if (mode.historyRecall === true) {
      // 历史召回不自动弹面板（命令原文留在输入框里，用户可继续编辑或回车）。
      paletteOpen.set(false);
      paletteDismissedFor = text;
      paletteIndex.set(0);
      return;
    }
    if (text.startsWith("/") && text !== paletteDismissedFor) {
      paletteOpen.set(true);
      if (text !== previous) paletteIndex.set(0);
    } else if (!text.startsWith("/")) {
      paletteOpen.set(false);
      paletteDismissedFor = undefined;
      paletteIndex.set(0);
    }
  };

  const recordHistory = (text: string): void => {
    const trimmed = text.trim();
    if (trimmed.length === 0) return;
    if (inputHistory.at(-1) !== trimmed) inputHistory.push(trimmed);
    if (inputHistory.length > 100) inputHistory.shift();
    historyIndex = -1;
    historyDraft = "";
  };

  const historyUp = (): boolean => {
    if (inputHistory.length === 0) return false;
    if (historyIndex === -1) {
      historyDraft = draftText.peek();
      historyIndex = inputHistory.length - 1;
    } else if (historyIndex > 0) {
      historyIndex -= 1;
    }
    const text = inputHistory[historyIndex]!;
    applyDraft(text, text.length, { historyRecall: true });
    return true;
  };

  const historyDown = (): boolean => {
    if (historyIndex === -1) return false;
    if (historyIndex < inputHistory.length - 1) {
      historyIndex += 1;
      const text = inputHistory[historyIndex]!;
      applyDraft(text, text.length, { historyRecall: true });
    } else {
      historyIndex = -1;
      applyDraft(historyDraft, historyDraft.length, { historyRecall: true });
    }
    return true;
  };

  const currentPaletteItems = (): readonly SlashCommandDef[] => filterSlashCommands(draftText.peek());

  const selectedPaletteCommand = (): SlashCommandDef | undefined => {
    const items = currentPaletteItems();
    if (items.length === 0) return undefined;
    const index = Math.max(0, Math.min(items.length - 1, paletteIndex.peek()));
    return items[index];
  };

  const closePalette = (dismiss: boolean): void => {
    if (dismiss) paletteDismissedFor = draftText.peek();
    paletteOpen.set(false);
    hostRef?.requestFrame();
  };

  const movePalette = (delta: number): void => {
    const items = currentPaletteItems();
    if (items.length === 0) return;
    const current = Math.max(0, Math.min(items.length - 1, paletteIndex.peek()));
    const next = (current + delta + items.length) % items.length;
    paletteIndex.set(next);
    hostRef?.requestFrame();
  };

  /** Tab：补全选中的命令名（带尾随空格便于继续输入参数），面板关闭。 */
  const completePaletteSelection = (): void => {
    const def = selectedPaletteCommand();
    if (def === undefined) return;
    const completed = `/${def.name} `;
    applyDraft(completed, completed.length);
    paletteDismissedFor = completed;
    paletteOpen.set(false);
    hostRef?.requestFrame();
  };

  /** 面板内 Enter：执行选中命令（保留用户已输入的参数），清空输入框并关闭面板。 */
  const executePaletteSelection = (): void => {
    if (busy.peek()) return;
    const raw = draftText.peek().trim();
    const def = selectedPaletteCommand();
    applyDraft("", 0);
    paletteOpen.set(false);
    if (def === undefined) {
      // 没有匹配项：按用户原样解析（未知命令给中文提示，不发给模型）。
      const parsed = parseSlashInput(raw);
      if (parsed !== undefined) {
        recordHistory(raw);
        dispatchSlashInput(parsed, `/${parsed.name}`);
      }
      forcePaint();
      return;
    }
    const parsed = parseSlashInput(raw);
    let args = "";
    if (parsed !== undefined) {
      const token = parsed.rawName.toLowerCase();
      if (parsed.args.length > 0 && (token === def.name || def.name.startsWith(token))) args = parsed.args;
    }
    const canonical = `/${def.name}${args.length > 0 ? ` ${args}` : ""}`;
    recordHistory(canonical);
    const canonicalParsed = parseSlashInput(canonical);
    if (canonicalParsed !== undefined) dispatchSlashInput(canonicalParsed, canonical);
    forcePaint();
  };

  const closeStepStreams = (): void => {
    if (currentText !== undefined) {
      currentText.streaming.set(false);
      currentText = undefined;
    }
    currentThinking = undefined;
  };

  /** 结束当前挂起的审批卡片（默认拒绝/取消，保证 promise 不会泄漏）。 */
  const settlePendingApproval = (allow: boolean, status: ApprovalStatus): void => {
    const pending = pendingApproval;
    if (pending === undefined) return;
    pendingApproval = undefined;
    pending.finish(allow, status);
  };

  /** ask 模式审批回调：在 transcript 里插入 inline y/N 确认卡片，等用户按键。 */
  const requestApproval = (request: ToolApprovalRequest): Promise<boolean> => {
    const state = createApprovalState(request, theme.symbols.ellipsis);
    addEntry(createApprovalNode(theme, state));
    forcePaint();
    return new Promise<boolean>(resolve => {
      let settled = false;
      const finish = (allow: boolean, status: ApprovalStatus): void => {
        if (settled) return;
        settled = true;
        state.status.set(status);
        if (pendingApproval !== undefined && pendingApproval.state === state) pendingApproval = undefined;
        forcePaint();
        resolve(allow);
      };
      pendingApproval = { finish, state };
    });
  };

  /** 中断当前回合/命令：先 abort（让 runTurn / bash 走取消路径），再收尾挂起的审批卡片。 */
  const abortActiveTurn = (): void => {
    const controller = activeAbort;
    if (controller !== undefined && !controller.signal.aborted) controller.abort();
    settlePendingApproval(false, "cancelled");
  };

  /** `/permissions` 文本命令：不带参数往返切换，带 ask / full-access 显式设置。 */
  const handlePermissionsCommand = (raw: string): void => {
    const copyPermissions = copy.permissions;
    const arg = raw.slice("/permissions".length).trim();
    let next: TuiPermissionMode;
    if (arg.length === 0) {
      next = permissionMode.peek() === "ask" ? "full-access" : "ask";
    } else if (arg === copyPermissions.ask || arg === copyPermissions.fullAccess) {
      next = arg;
    } else {
      addEntry(createNoticeNode(theme, `${copyPermissions.unknownArg(arg)}${copyPermissions.usage}`, "error"));
      forcePaint();
      return;
    }
    permissionMode.set(next);
    addEntry(createNoticeNode(theme, copyPermissions.switched(next), "info"));
    forcePaint();
  };

  /** `/system`：输出实际发送的 system 原文（逐字节来自 SYSTEM.md）；无则提示「未配置 SYSTEM」。 */
  const showSystemPrompt = (): void => {
    let content: string | undefined;
    try {
      content = resolveSystemPrompt({ cwd, sonarHome })?.content;
    } catch (error) {
      addEntry(createNoticeNode(theme, errorMessage(error), "error"));
      forcePaint();
      return;
    }
    if (content === undefined) {
      addEntry(createNoticeNode(theme, copy.system.unset, "warning"));
    } else if (content.length === 0) {
      addEntry(createNoticeNode(theme, copy.system.empty, "warning"));
    } else {
      addEntry(createSystemOutputNode(theme, content));
    }
    forcePaint();
  };

  /** `/persona <名>`：只从项目 .sonar/personas/<名>.md 选定（不设全局/默认）；对话开始时注入一次。 */
  const handlePersonaCommand = (raw: string): void => {
    const name = raw.slice("/persona".length).trim();
    if (name.length === 0) {
      addEntry(createNoticeNode(theme, copy.persona.usage, "warning"));
      forcePaint();
      return;
    }
    if (!isValidPersonaName(name)) {
      addEntry(createNoticeNode(theme, copy.persona.invalidName(name), "error"));
      forcePaint();
      return;
    }
    let personaExists: boolean;
    try {
      personaExists = resolvePersona({ cwd, name }) !== undefined;
    } catch (error) {
      addEntry(createNoticeNode(theme, errorMessage(error), "error"));
      forcePaint();
      return;
    }
    if (!personaExists) {
      addEntry(createNoticeNode(theme, copy.persona.missing(name), "error"));
      forcePaint();
      return;
    }
    activePersona = name;
    const started = session?.list().some((record) => record.role === "user") ?? false;
    addEntry(
      createNoticeNode(theme, started ? copy.persona.selectedStarted(name) : copy.persona.selected(name), "info"),
    );
    forcePaint();
  };

  /** `/reload`：重载当前人设改动，追加新注入块（旧块保留），下一回合生效。 */
  const handleReloadCommand = (): void => {
    const name = activePersona;
    if (name === undefined) {
      addEntry(createNoticeNode(theme, copy.reload.noPersona, "warning"));
      forcePaint();
      return;
    }
    if (session === undefined) {
      addEntry(createNoticeNode(theme, copy.reload.noSession, "error"));
      forcePaint();
      return;
    }
    let result: ReturnType<typeof reloadPersonaInjection>;
    try {
      result = reloadPersonaInjection(session, { cwd, name });
    } catch (error) {
      addEntry(createNoticeNode(theme, errorMessage(error), "error"));
      forcePaint();
      return;
    }
    if (result.status === "missing") {
      addEntry(createNoticeNode(theme, copy.reload.missing(name), "error"));
      forcePaint();
      return;
    }
    if (result.status === "unchanged") {
      addEntry(createNoticeNode(theme, copy.reload.unchanged(name), "info"));
      forcePaint();
      return;
    }
    const state: InjectionState = {
      kind: "persona",
      label: result.record.label ?? personaLabel(name),
      content: result.record.content,
    };
    addEntry(createInjectionNode(theme, state, expanded));
    addEntry(createNoticeNode(theme, copy.reload.reloaded(name), "info"));
    refreshStatusContext();
    forcePaint();
  };

  /** `/context`：查看上下文估算明细（分段 / 总量 / 窗口 / 预留 / 阈值 / 是否已压缩）。 */
  const handleContextCommand = (raw: string): void => {
    const arg = raw.slice("/context".length).trim();
    const cc = copy.contextCommand;
    if (arg.length > 0) {
      addEntry(createNoticeNode(theme, cc.usage, "warning"));
      forcePaint();
      return;
    }
    refreshSystemCache();
    const status = resolveContextStatus({
      branch: session === undefined ? [] : session.currentBranch(),
      ...(currentSystemContent !== undefined ? { system: currentSystemContent } : {}),
      ...(contextWindow !== undefined ? { contextWindow } : {}),
    });
    refreshStatusContext();
    const lines = [
      cc.header,
      cc.current(status.usedTokens, status.source === "usage" ? cc.sourceUsage : cc.sourceEstimate),
      cc.segments,
      cc.segmentLine(cc.labels.system, status.breakdown.system),
      cc.segmentLine(cc.labels.injected, status.breakdown.injected),
      cc.segmentLine(cc.labels.user, status.breakdown.user),
      cc.segmentLine(cc.labels.assistant, status.breakdown.assistant),
      cc.segmentLine(cc.labels.tool, status.breakdown.tool),
      cc.total(status.breakdown.total),
      status.contextWindow !== undefined
        ? cc.window(formatTokenCount(status.contextWindow), status.contextWindow)
        : cc.windowUnset,
      cc.reserve(status.reserveTokens),
      status.contextWindow !== undefined && status.thresholdTokens !== undefined
        ? cc.threshold(formatTokenCount(status.thresholdTokens), status.thresholdTokens)
        : cc.thresholdUnset,
      status.compacted
        ? cc.compactedYes(status.summaryRecordId ?? cc.unknownNode)
        : cc.compactedNo,
      ...(currentSystemError !== undefined
        ? [cc.systemError(singleLine(stripControl(currentSystemError)))]
        : []),
    ];
    addEntry(createNoticeNode(theme, lines.join("\n"), "info"));
    forcePaint();
  };

  /** `/usage`：查看当前会话分支累计用量（真实 usage 累计 + 上次估算）。 */
  const handleUsageCommand = (raw: string): void => {
    const arg = raw.slice("/usage".length).trim();
    const uc = copy.usageCommand;
    if (arg.length > 0) {
      addEntry(createNoticeNode(theme, uc.usage, "warning"));
      forcePaint();
      return;
    }
    refreshSystemCache();
    const summary = summarizeUsage({
      branch: session === undefined ? [] : session.currentBranch(),
      ...(currentSystemContent !== undefined ? { system: currentSystemContent } : {}),
      ...(contextWindow !== undefined ? { contextWindow } : {}),
    });
    const lines = [
      uc.header,
      uc.input(summary.total.inputTokens),
      uc.output(summary.total.outputTokens),
      uc.total(summary.total.totalTokens),
      summary.reportedRequests > 0
        ? uc.requests(summary.reportedRequests, summary.compactionRequests)
        : uc.noRealUsage,
      uc.lastEstimate(summary.lastEstimateTokens),
    ];
    addEntry(createNoticeNode(theme, lines.join("\n"), "info"));
    forcePaint();
  };

  /** `/compact [补充指令]`：手动压缩（与自动压缩共用 core compactSession）；摘要写回会话树可展开。 */
  const handleCompactCommand = (raw: string): void => {
    const instruction = raw.slice("/compact".length).trim();
    const cc = copy.compaction;
    if (session === undefined) {
      addEntry(createNoticeNode(theme, cc.noSession, "error"));
      forcePaint();
      return;
    }
    if (provider === undefined) {
      addEntry(createNoticeNode(theme, cc.noProvider, "error"));
      forcePaint();
      return;
    }
    if (session.currentBranch().length === 0) {
      addEntry(createNoticeNode(theme, cc.empty, "warning"));
      forcePaint();
      return;
    }
    const controller = new AbortController();
    activeAbort = controller;
    lastIdleCtrlCAt = 0;
    busy.set(true);
    compacting.set(true);
    forcePaint();
    void (async () => {
      try {
        refreshSystemCache();
        const result = await compactSession({
          provider,
          session,
          ...(currentSystemContent !== undefined ? { system: currentSystemContent } : {}),
          ...(contextWindow !== undefined ? { contextWindow } : {}),
          ...(instruction.length > 0 ? { instruction } : {}),
          signal: controller.signal,
        });
        if (stopped) return;
        const state: InjectionState = { kind: "compaction", label: cc.label, content: result.summary };
        addEntry(createInjectionNode(theme, state, expanded));
        addEntry(
          createNoticeNode(
            theme,
            cc.done(
              result.record.id,
              result.keptMessages,
              result.beforeTokens,
              result.afterTokens,
              instruction.length > 0 ? instruction : undefined,
            ),
            "info",
          ),
        );
        refreshStatusContext();
      } catch (error) {
        if (stopped) return;
        if (controller.signal.aborted) {
          addEntry(createNoticeNode(theme, cc.aborted, "warning"));
        } else {
          addEntry(createNoticeNode(theme, cc.failed(errorMessage(error)), "error"));
        }
        refreshStatusContext();
      } finally {
        compacting.set(false);
        if (activeAbort === controller) {
          activeAbort = undefined;
          busy.set(false);
        }
        forcePaint();
      }
    })();
  };

  /** `!命令` 直跑：不经模型，直接本地执行并在 exec-run 卡片里显示状态与输出。 */
  const runShellDirect = (command: string): void => {
    if (command.length === 0) {
      addEntry(createNoticeNode(theme, copy.exec.emptyCommand, "warning"));
      forcePaint();
      return;
    }
    const state: ExecRunState = createExecRunState(command);
    addEntry(createExecRunNode(theme, state, expanded));
    const controller = new AbortController();
    activeAbort = controller;
    lastIdleCtrlCAt = 0;
    busy.set(true);
    forcePaint();
    void (async () => {
      try {
        const result = await runBashCommand(command, { cwd, signal: controller.signal });
        if (stopped) return;
        state.content.set(result.content);
        state.exitCode.set(result.exitCode);
        state.timedOut.set(result.timedOut);
        state.status.set(result.aborted ? "cancelled" : result.ok ? "done" : "error");
      } catch (error) {
        if (stopped) return;
        state.content.set(errorMessage(error));
        state.status.set("error");
      } finally {
        if (activeAbort === controller) {
          activeAbort = undefined;
          busy.set(false);
        }
        forcePaint();
      }
    })();
  };

  /** 处理一个引擎事件；返回是否为本回合的终止事件（done/error/aborted）。 */
  const handleEvent = (event: AgentEvent): boolean => {
    switch (event.type) {
      case "injected": {
        const state: InjectionState = { kind: event.kind, label: event.label, content: event.content };
        const node = createInjectionNode(theme, state, expanded);
        if (pendingUserIndex >= 0) {
          const index = pendingUserIndex;
          entries.update((list) => {
            const next = [...list];
            next.splice(index, 0, node);
            return next;
          });
          pendingUserIndex += 1;
        } else {
          addEntry(node);
        }
        refreshStatusContext();
        forcePaint();
        return false;
      }
      case "text": {
        if (event.delta.length === 0) return false;
        if (currentText === undefined) {
          const state = createAssistantState();
          currentText = state;
          addEntry(createAssistantNode(state));
        }
        currentText.text.update(value => value + event.delta);
        return false;
      }
      case "thinking": {
        if (event.delta.length === 0) return false;
        if (currentThinking === undefined) {
          const state = createThinkingState();
          currentThinking = state;
          addEntry(createThinkingNode(theme, state, expanded));
        }
        currentThinking.text.update(value => value + event.delta);
        return false;
      }
      case "tool_call": {
        closeStepStreams();
        const state = createToolState(theme, { name: event.name, arguments: event.arguments });
        toolStates.set(event.id, state);
        addEntry(createToolNode(theme, state, expanded));
        refreshStatusContext();
        forcePaint();
        return false;
      }
      case "tool_result": {
        const existingState = toolStates.get(event.toolCallId);
        if (existingState !== undefined) {
          existingState.content.set(event.content);
          // 取消时补的占位结果由引擎打结构化标记（不靠比对正文文案）。
          existingState.status.set(event.aborted === true ? "cancelled" : event.ok ? "done" : "error");
          refreshStatusContext();
          return false;
        }
        // 没有前置 tool_call 事件的 tool_result：分支续聊时引擎补的「未执行」占位结果
        // （例如 /tree 跳到多工具批次的非末尾 tool 节点，兄弟 call 的占位）。
        // 新建一张工具卡插在本回合用户消息之前（与落盘/请求顺序一致），让所见即所得。
        const state = createToolState(theme, { name: event.name, arguments: "" });
        state.content.set(event.content);
        state.status.set(event.aborted === true ? "cancelled" : event.ok ? "done" : "error");
        toolStates.set(event.toolCallId, state);
        const node = createToolNode(theme, state, expanded);
        if (pendingUserIndex >= 0) {
          const index = pendingUserIndex;
          entries.update((list) => {
            const next = [...list];
            next.splice(index, 0, node);
            return next;
          });
          pendingUserIndex += 1;
        } else {
          addEntry(node);
        }
        refreshStatusContext();
        forcePaint();
        return false;
      }
      case "compacted": {
        // 自动压缩：摘要块可展开 + 提示行（压缩后请求上下文 = 摘要 + 最近保留）。
        const state: InjectionState = { kind: "compaction", label: copy.compaction.label, content: event.summary };
        addEntry(createInjectionNode(theme, state, expanded));
        addEntry(
          createNoticeNode(
            theme,
            copy.compaction.autoNotice(event.beforeTokens, event.afterTokens, event.keptMessages),
            "info",
          ),
        );
        refreshStatusContext();
        forcePaint();
        return false;
      }
      case "context":
        // 压缩后的上下文状态事件：刷新状态行（不额外显示卡片，避免噪音）。
        refreshStatusContext();
        return false;
      case "aborted":
        closeStepStreams();
        addEntry(createNoticeNode(theme, copy.transcript.aborted, "warning"));
        refreshStatusContext();
        return true;
      case "error":
        closeStepStreams();
        addEntry(createNoticeNode(theme, event.message, "error"));
        refreshStatusContext();
        return true;
      case "done":
        closeStepStreams();
        refreshStatusContext();
        return true;
      case "usage":
        if (session === undefined) liveUsageTotal += event.usage.totalTokens;
        refreshStatusContext();
        return false;
    }
  };

  const runAgentTurn = async (prompt: string, controller: AbortController): Promise<void> => {
    /** 已经渲染过本回合的终止事件（done/error/aborted），异常兜底时不再重复提示。 */
    let terminalHandled = false;
    try {
      if (provider === undefined) {
        addEntry(createNoticeNode(theme, copy.transcript.missingProvider, "error"));
        return;
      }
      // 提示词三层（ticket 07）：system 只来自 SYSTEM.md（项目就近优先 → 全局 → 无）；
      // AGENTS 由 runTurn 自动同步注入会话树；人设只在对话开始时注入一次。
      refreshSystemCache();
      const systemSource = currentSystemContent === undefined ? undefined : { content: currentSystemContent };
      const stream = runTurn(
        {
          provider,
          cwd,
          tools,
          session,
          signal: controller.signal,
          sonarHome,
          ...(systemSource !== undefined ? { system: systemSource.content } : {}),
          ...(activePersona !== undefined ? { persona: activePersona } : {}),
          // 上下文窗口来自 config.models[model].contextWindow；缺省不启用自动压缩。
          ...(contextWindow !== undefined ? { contextWindow } : {}),
          // 思考强度（ticket 10）：off/缺省不进 ChatRequest；其余档位透传给 provider 映射。
          ...(effort.peek() !== "off" ? { effort: effort.peek() } : {}),
          // 默认 full-access 不弹确认；ask 模式下每个工具执行前经 requestApproval 弹 y/N 卡片。
          ...(permissionMode.peek() === "ask" ? { approveTool: requestApproval } : {}),
        },
        prompt,
      );
      for await (const event of stream) {
        if (stopped) return;
        if (handleEvent(event)) terminalHandled = true;
      }
    } catch (error) {
      if (stopped) return;
      if (!terminalHandled) {
        closeStepStreams();
        const notice = controller.signal.aborted
          ? createNoticeNode(theme, copy.transcript.aborted, "warning")
          : createNoticeNode(theme, errorMessage(error), "error");
        addEntry(notice);
      }
    } finally {
      closeStepStreams();
      settlePendingApproval(false, "cancelled");
      pendingUserIndex = -1;
      if (activeAbort === controller) {
        activeAbort = undefined;
        busy.set(false);
      }
      refreshGitInfo();
      refreshStatusContext();
    }
  };

  /** 会话树/恢复/导出等命令的纯文案辅助。 */
  const firstLine = (text: string): string => text.split("\n")[0] ?? text;

  /**
   * 重建 transcript（`/resume`、`/tree <id>`、`/fork`、启动时 `--resume`）：
   * 只按当前分支 root → 当前节点 还原（用户/助手/注入块/工具卡，无旧分支污染），
   * 工具卡状态按落盘的 `ok` / `aborted` 还原；旧分支记录仍保留在会话文件里。
   */
  const rebuildTranscript = (): void => {
    entries.set([]);
    currentText = undefined;
    currentThinking = undefined;
    toolStates = new Map();
    if (session === undefined) return;
    const callInfo = new Map<string, { name: string; arguments: string }>();
    for (const record of session.currentBranch()) {
      if (record.role === "user") {
        addEntry(createUserMessageNode(theme, record.content));
      } else if (record.role === "injected") {
        addEntry(
          createInjectionNode(
            theme,
            {
              kind: record.kind ?? "agents",
              label: record.label ?? "",
              content: record.content,
            },
            expanded,
          ),
        );
      } else if (record.role === "assistant") {
        if (record.content.length > 0) {
          const state = createAssistantState();
          state.text.set(record.content);
          state.streaming.set(false);
          addEntry(createAssistantNode(state));
        }
        for (const call of record.toolCalls ?? []) {
          callInfo.set(call.id, { name: call.name, arguments: call.arguments });
        }
      } else if (record.role === "tool") {
        const info = record.toolCallId !== undefined ? callInfo.get(record.toolCallId) : undefined;
        const state = createToolState(theme, {
          name: record.name ?? info?.name ?? "tool",
          arguments: info?.arguments ?? "",
        });
        state.content.set(record.content);
        // 旧版会话文件（02-07）没有 ok 字段：按兼容取舍视为成功（ok===false 才是失败）。
        state.status.set(record.aborted === true ? "cancelled" : record.ok === false ? "error" : "done");
        addEntry(createToolNode(theme, state, expanded));
      }
    }
  };

  /** `/new`：开新会话（新 session id / 新文件；旧文件保留不动）。 */
  const handleNewCommand = (raw: string): void => {
    const arg = raw.slice("/new".length).trim();
    if (arg.length > 0) {
      addEntry(createNoticeNode(theme, copy.sessionNew.usage, "warning"));
      forcePaint();
      return;
    }
    if (session === undefined) {
      addEntry(createNoticeNode(theme, copy.sessionNew.noStore, "error"));
      forcePaint();
      return;
    }
    const oldFile = session.file;
    let next: SessionStore;
    try {
      next = new SessionStore({ dataDir: session.dataDir, cwd: session.cwd });
    } catch (error) {
      addEntry(createNoticeNode(theme, errorMessage(error), "error"));
      forcePaint();
      return;
    }
    session = next;
    entries.set([]);
    currentText = undefined;
    currentThinking = undefined;
    toolStates = new Map();
    pendingUserIndex = -1;
    refreshSessionLabel();
    refreshStatusContext();
    addEntry(createNoticeNode(theme, copy.sessionNew.created(next.id, oldFile), "info"));
    forcePaint();
  };

  /** `/session`：查看当前会话信息（id / 标题 / 路径 / 消息数 / 当前节点 / 分支叶子）。 */
  const handleSessionCommand = (raw: string): void => {
    const arg = raw.slice("/session".length).trim();
    if (arg.length > 0) {
      addEntry(createNoticeNode(theme, copy.sessionInfo.usage, "warning"));
      forcePaint();
      return;
    }
    if (session === undefined) {
      addEntry(createNoticeNode(theme, copy.sessionInfo.noStore, "error"));
      forcePaint();
      return;
    }
    const info = copy.sessionInfo;
    const title = session.title();
    const lines: string[] = [
      info.line(info.idLabel, session.id),
      info.line(info.titleLabel, title ?? info.unnamed),
      info.line(info.pathLabel, session.file),
      info.line(info.fileNameLabel, `${session.id}.jsonl`),
      info.line(
        info.messagesLabel,
        info.messagesValue(session.list().length, session.currentBranch().length),
      ),
      info.line(info.nodeLabel, session.currentLeafId() ?? info.emptyValue),
      info.line(info.leavesLabel, info.leavesValue(session.leaves().length)),
    ];
    addEntry(createNoticeNode(theme, lines.join("\n"), "info"));
    forcePaint();
  };

  /** `/resume [id]`：不带参数列出当前项目会话；带 id 恢复旧会话当前分支并重建 transcript。 */
  const handleResumeCommand = (raw: string): void => {
    const arg = raw.slice("/resume".length).trim();
    if (session === undefined) {
      addEntry(createNoticeNode(theme, copy.sessionResume.noStore, "error"));
      forcePaint();
      return;
    }
    const dataDir = session.dataDir;
    const sessionCwd = session.cwd;
    if (arg.length === 0) {
      let summaries: ReturnType<typeof listSessions>;
      try {
        summaries = listSessions({ dataDir, cwd: sessionCwd });
      } catch (error) {
        addEntry(createNoticeNode(theme, errorMessage(error), "error"));
        forcePaint();
        return;
      }
      if (summaries.length === 0) {
        addEntry(createNoticeNode(theme, copy.sessionResume.listEmpty, "warning"));
        forcePaint();
        return;
      }
      const lines: string[] = [copy.sessionResume.listHeader];
      for (const summary of summaries) {
        const mark =
          summary.id === session.id ? copy.sessionResume.listCurrentMark : copy.sessionResume.listOtherMark;
        const updated = summary.updatedAt.replace("T", " ").slice(0, 19);
        let line = `${mark}${copy.sessionResume.listLine(
          summary.id,
          summary.title,
          summary.messageCount,
          summary.branchCount,
          updated,
        )}`;
        if (summary.error !== undefined) line += copy.sessionResume.listInvalid(firstLine(summary.error));
        lines.push(line);
      }
      lines.push(copy.sessionResume.listHint);
      addEntry(createNoticeNode(theme, lines.join("\n"), "info"));
      forcePaint();
      return;
    }
    try {
      const loaded = loadSession({ dataDir, cwd: sessionCwd, sessionId: arg });
      session = loaded;
      rebuildTranscript();
      refreshSessionLabel();
      refreshStatusContext();
      addEntry(createNoticeNode(theme, copy.sessionResume.resumed(loaded.id, loaded.list().length), "info"));
      forcePaint();
    } catch (error) {
      addEntry(createNoticeNode(theme, errorMessage(error), "error"));
      forcePaint();
    }
  };

  /** `/fork [node-id]`：在指定节点（缺省当前节点）开新分支；后续 append 的 parentId 指向该节点。 */
  const handleForkCommand = (raw: string): void => {
    const arg = raw.slice("/fork".length).trim();
    if (session === undefined) {
      addEntry(createNoticeNode(theme, copy.sessionFork.noStore, "error"));
      forcePaint();
      return;
    }
    if (session.list().length === 0) {
      addEntry(createNoticeNode(theme, copy.sessionFork.empty, "warning"));
      forcePaint();
      return;
    }
    try {
      const target = arg.length === 0 ? session.currentLeafId() : session.resolveNodeId(arg);
      if (target === null) {
        addEntry(createNoticeNode(theme, copy.sessionFork.empty, "warning"));
        forcePaint();
        return;
      }
      session.setCurrentNode(target);
      rebuildTranscript();
      refreshStatusContext();
      addEntry(createNoticeNode(theme, copy.sessionFork.forked(target), "info"));
      forcePaint();
    } catch (error) {
      addEntry(createNoticeNode(theme, errorMessage(error), "error"));
      forcePaint();
    }
  };

  /** `/tree [node-id]`：展示整棵会话树；带 id 时跳到该节点并重建该分支 transcript 继续聊。 */
  const handleTreeCommand = (raw: string): void => {
    const arg = raw.slice("/tree".length).trim();
    if (session === undefined) {
      addEntry(createNoticeNode(theme, copy.sessionTree.noStore, "error"));
      forcePaint();
      return;
    }
    if (arg.length === 0) {
      const lines = formatSessionTreeLines(session);
      if (lines.length === 0) {
        addEntry(createNoticeNode(theme, copy.sessionTree.empty, "warning"));
      } else {
        addEntry(createNoticeNode(theme, lines.join("\n"), "info"));
      }
      forcePaint();
      return;
    }
    try {
      const target = session.resolveNodeId(arg);
      session.setCurrentNode(target);
      rebuildTranscript();
      refreshStatusContext();
      addEntry(createNoticeNode(theme, copy.sessionTree.jumped(target), "info"));
      forcePaint();
    } catch (error) {
      addEntry(createNoticeNode(theme, errorMessage(error), "error"));
      forcePaint();
    }
  };

  /** `/rename <title>`：重命名当前会话（独立元数据 sidecar，不改写历史消息行）。 */
  const handleRenameCommand = (raw: string): void => {
    const title = singleLine(stripControl(raw.slice("/rename".length))).trim();
    if (session === undefined) {
      addEntry(createNoticeNode(theme, copy.sessionRename.noStore, "error"));
      forcePaint();
      return;
    }
    if (title.length === 0) {
      addEntry(createNoticeNode(theme, copy.sessionRename.usage, "warning"));
      forcePaint();
      return;
    }
    try {
      session.setTitle(title);
      refreshSessionLabel();
      addEntry(createNoticeNode(theme, copy.sessionRename.renamed(title), "info"));
      forcePaint();
    } catch (error) {
      addEntry(createNoticeNode(theme, errorMessage(error), "error"));
      forcePaint();
    }
  };

  /** `/export [path]`：把当前分支导出为可读 Markdown（缺省写入数据目录 exports/）。 */
  const handleExportCommand = (raw: string): void => {
    const rawPath = raw.slice("/export".length).trim();
    if (session === undefined) {
      addEntry(createNoticeNode(theme, copy.sessionExport.noStore, "error"));
      forcePaint();
      return;
    }
    if (session.currentBranch().length === 0) {
      addEntry(createNoticeNode(theme, copy.sessionExport.empty, "warning"));
      forcePaint();
      return;
    }
    try {
      let targetPath: string;
      if (rawPath.length === 0) {
        targetPath = join(session.dataDir, "exports", projectSlug(session.cwd), `${session.id}.md`);
      } else {
        const expanded = rawPath === "~" ? homedir() : rawPath.startsWith("~/") ? join(homedir(), rawPath.slice(2)) : rawPath;
        const absolute = resolve(cwd, expanded);
        let isDir = rawPath.endsWith("/") || rawPath.endsWith("\\");
        if (!isDir) {
          try {
            isDir = statSync(absolute).isDirectory();
          } catch {
            isDir = false;
          }
        }
        targetPath = isDir ? join(absolute, `${session.id}.md`) : absolute;
      }
      const markdown = buildSessionExportMarkdown(session);
      mkdirSync(dirname(targetPath), { recursive: true });
      writeFileSync(targetPath, markdown, "utf8");
      addEntry(
        createNoticeNode(
          theme,
          copy.sessionExport.exported(targetPath, session.currentBranch().length),
          "info",
        ),
      );
      forcePaint();
    } catch (error) {
      addEntry(createNoticeNode(theme, copy.sessionExport.failed(errorMessage(error)), "error"));
      forcePaint();
    }
  };

  /** `/copy`：复制当前分支最后一条助手回复（平台命令 → OSC 52；不可用时中文提示不崩）。 */
  const handleCopyCommand = (raw: string): void => {
    const arg = raw.slice("/copy".length).trim();
    if (arg.length > 0) {
      addEntry(createNoticeNode(theme, copy.sessionCopy.usage, "warning"));
      forcePaint();
      return;
    }
    if (session === undefined) {
      addEntry(createNoticeNode(theme, copy.sessionCopy.noStore, "error"));
      forcePaint();
      return;
    }
    const reply = findLastAssistantReply(session);
    if (reply === undefined) {
      addEntry(createNoticeNode(theme, copy.sessionCopy.empty, "warning"));
      forcePaint();
      return;
    }
    let result: ClipboardResult;
    try {
      const copyFn = options.clipboard ?? ((text: string) => copyTextToClipboard(text, { env }));
      result = copyFn(reply);
    } catch (error) {
      result = { ok: false, error: errorMessage(error) };
    }
    if (result.ok) {
      addEntry(createNoticeNode(theme, copy.sessionCopy.copied([...reply].length), "info"));
    } else {
      addEntry(createNoticeNode(theme, copy.sessionCopy.unavailable(result.error), "warning"));
    }
    forcePaint();
  };

  /** 不接受参数的命令：带参数时中文提示并不执行。 */
  const rejectUnexpectedArgs = (name: string, raw: string, usage?: string): boolean => {
    const parsed = parseSlashInput(raw);
    if (parsed === undefined || parsed.args.length === 0) return false;
    addEntry(createNoticeNode(theme, copy.slash.notices.unexpectedArgs(name, usage), "warning"));
    forcePaint();
    return true;
  };

  /** `/model [id]`：无参列出可用模型 + 当前；带 id 切换 provider/模型并更新状态行。 */
  const handleModelCommand = (raw: string): void => {
    const mc = copy.model;
    const arg = parseSlashInput(raw)?.args ?? "";
    const current = currentModel.peek();
    if (arg.length === 0) {
      if (availableModels.length === 0) {
        addEntry(createNoticeNode(theme, mc.none, "warning"));
      } else {
        const lines: string[] = [mc.header(availableModels.length, current ?? copy.status.modelUnset)];
        for (const id of availableModels) {
          lines.push(
            `${id === current ? mc.currentMark : mc.otherMark}${id}${id === current ? ` ${mc.currentLabel}` : ""}`,
          );
        }
        addEntry(createNoticeNode(theme, lines.join("\n"), "info"));
      }
      forcePaint();
      return;
    }
    if (availableModels.length > 0 && !availableModels.includes(arg)) {
      addEntry(createNoticeNode(theme, mc.unknown(arg, availableModels), "error"));
      forcePaint();
      return;
    }
    if (options.switchModel === undefined) {
      addEntry(createNoticeNode(theme, mc.switchUnavailable, "warning"));
      forcePaint();
      return;
    }
    try {
      const switched = options.switchModel(arg);
      provider = switched.provider;
      currentModel.set(arg);
      contextWindow = normalizeContextWindow(switched.contextWindow);
      refreshStatusContext();
      addEntry(createNoticeNode(theme, mc.switched(arg), "info"));
    } catch (error) {
      // 配置/凭据/provider 错误均为中文消息；不改变当前模型，不崩溃。
      addEntry(createNoticeNode(theme, mc.failed(errorMessage(error)), "error"));
    }
    forcePaint();
  };

  /** `/effort [off|low|medium|high]`：无参显示当前，带参设置（下一个 ChatRequest 生效）。 */
  const handleEffortCommand = (raw: string): void => {
    const ec = copy.effort;
    const arg = parseSlashInput(raw)?.args ?? "";
    if (arg.length === 0) {
      addEntry(createNoticeNode(theme, ec.current(effort.peek()), "info"));
      forcePaint();
      return;
    }
    const normalized = arg.toLowerCase();
    if (!(EFFORT_LEVELS as readonly string[]).includes(normalized)) {
      addEntry(createNoticeNode(theme, ec.unknown(arg), "error"));
      forcePaint();
      return;
    }
    effort.set(normalized as EffortLevel);
    addEntry(createNoticeNode(theme, ec.switched(normalized), "info"));
    forcePaint();
  };

  /** `/tools`：列出工具名/描述/来源与数量。 */
  const handleToolsCommand = (raw: string): void => {
    if (rejectUnexpectedArgs("tools", raw, copy.tools.usage)) return;
    const tc = copy.tools;
    // 发现到技能时引擎会额外注册内置 `skill` 工具（按需加载 SKILL.md 全文），这里一并列出。
    const discovered = discoverSkills({ cwd, sonarHome });
    const listed: { name: string; description: string }[] = [...tools];
    if (discovered.skills.length > 0 && !tools.some((tool) => tool.name === SKILL_TOOL_NAME)) {
      listed.push({ name: SKILL_TOOL_NAME, description: SKILL_TOOL_DESCRIPTION });
    }
    const lines: string[] = [tc.header(listed.length)];
    if (listed.length === 0) {
      lines.push(tc.empty);
    } else {
      for (const tool of listed) {
        const mcpOrigin = mcp?.originOf(tool.name);
        const source = builtinToolNames.has(tool.name)
          ? tc.sourceBuiltin
          : mcpOrigin !== undefined
            ? tc.sourceMcp(mcpOrigin.server)
            : tc.sourceExternal;
        lines.push(tc.line(tool.name, source, singleLine(stripControl(tool.description))));
      }
    }
    addEntry(createNoticeNode(theme, lines.join("\n"), "info"));
    forcePaint();
  };

  /** `/mcp`：列出每个 MCP 服务器的真实连接状态（connected/error、工具数量、错误摘要）；无配置给中文提示。 */
  const handleMcpCommand = (raw: string): void => {
    if (rejectUnexpectedArgs("mcp", raw, copy.mcp.usage)) return;
    const mc = copy.mcp;
    const statuses = mcp?.statuses ?? [];
    if (statuses.length === 0) {
      addEntry(createNoticeNode(theme, mc.none, "info"));
      forcePaint();
      return;
    }
    const connected = statuses.filter((status) => status.status === "connected").length;
    const errors = statuses.length - connected;
    const lines: string[] = [mc.header(statuses.length, connected, errors)];
    for (const status of statuses) {
      if (status.status === "connected") {
        lines.push(mc.connectedLine(status.name, status.type, status.toolCount));
      } else {
        lines.push(mc.errorLine(status.name, status.type, status.toolCount));
        lines.push(mc.errorSummary(singleLine(stripControl(status.error ?? mc.unknownError))));
      }
    }
    addEntry(createNoticeNode(theme, lines.join("\n"), "info"));
    forcePaint();
  };

  /**
   * `/skills [技能名]`：不带参数列出已发现技能（名称 / 来源项目|全局 / 一句话描述）；
   * 带名称查看该技能 SKILL.md 全文与路径。坏文件/坏 frontmatter 以中文诊断显示，不崩溃。
   */
  const handleSkillsCommand = (raw: string): void => {
    const sc = copy.skills;
    const arg = (parseSlashInput(raw)?.args ?? "").trim();
    if (arg.length > 0 && /\s/.test(arg)) {
      addEntry(createNoticeNode(theme, copy.slash.notices.unexpectedArgs("skills", sc.usage), "warning"));
      forcePaint();
      return;
    }
    const discovery = discoverSkills({ cwd, sonarHome });
    if (arg.length > 0) {
      const loaded = loadSkill({ cwd, sonarHome, name: arg });
      if (!loaded.ok) {
        addEntry(createNoticeNode(theme, loaded.error, "error"));
        forcePaint();
        return;
      }
      const scopeLabel = loaded.skill.scope === "project" ? sc.scopeProject : sc.scopeGlobal;
      const detailLines = [sc.detailHeader(loaded.skill.name, scopeLabel), sc.detailPath(loaded.skill.path), sc.detailSeparator];
      detailLines.push(...loaded.content.split(/\r\n|\r|\n/).map((line) => stripControl(line)));
      addEntry(createNoticeNode(theme, detailLines.join("\n"), "info"));
      forcePaint();
      return;
    }
    const projectCount = discovery.skills.filter((skill) => skill.scope === "project").length;
    const globalCount = discovery.skills.filter((skill) => skill.scope === "global").length;
    if (discovery.skills.length === 0) {
      const roots = skillRootPaths({ cwd, sonarHome });
      addEntry(createNoticeNode(theme, sc.none(roots.project, roots.global), "info"));
    } else {
      const lines = [sc.header(discovery.skills.length, projectCount, globalCount)];
      for (const skill of discovery.skills) {
        const scopeLabel = skill.scope === "project" ? sc.scopeProject : sc.scopeGlobal;
        lines.push(sc.line(skill.name, scopeLabel, singleLine(stripControl(skill.description))));
      }
      addEntry(createNoticeNode(theme, lines.join("\n"), "info"));
    }
    if (discovery.diagnostics.length > 0) {
      const lines = [
        sc.diagnosticsHeader(discovery.diagnostics.length),
        ...discovery.diagnostics.map((item) => sc.diagnosticLine(item.message)),
      ];
      addEntry(createNoticeNode(theme, lines.join("\n"), "warning"));
    }
    forcePaint();
  };

  /** `/settings`：当前可见设置（模型/effort/权限/窗口/cwd/SONAR_HOME/config 路径/会话）。 */
  const handleSettingsCommand = (raw: string): void => {
    if (rejectUnexpectedArgs("settings", raw, copy.settings.usage)) return;
    const sc = copy.settings;
    const safe = (value: string): string => singleLine(stripControl(value));
    const mcpStatuses = mcp?.statuses ?? [];
    const mcpConnected = mcpStatuses.filter((status) => status.status === "connected").length;
    const mcpValue =
      mcpStatuses.length === 0
        ? sc.mcpUnset
        : sc.mcpSummary(mcpStatuses.length, mcpConnected, mcpStatuses.length - mcpConnected);
    const lines: string[] = [
      sc.header,
      sc.line(sc.labels.model, currentModel.peek() ?? sc.unset),
      sc.line(sc.labels.effort, effort.peek()),
      sc.line(sc.labels.permissions, permissionMode.peek()),
      sc.line(
        sc.labels.contextWindow,
        contextWindow !== undefined ? `${formatTokenCount(contextWindow)}（${contextWindow} token）` : sc.unset,
      ),
      sc.line(sc.labels.cwd, safe(cwd)),
      sc.line(sc.labels.repoRoot, gitInfo !== undefined ? safe(gitInfo.root) : sc.unset),
      sc.line(sc.labels.sonarHome, safe(sonarHome)),
      sc.line(sc.labels.config, safe(join(sonarHome, "config.json"))),
      sc.line(sc.labels.mcp, mcpValue),
      sc.line(sc.labels.session, session !== undefined ? safe(session.id) : sc.unset),
    ];
    addEntry(createNoticeNode(theme, lines.join("\n"), "info"));
    forcePaint();
  };

  /** `/help`：24 条命令列表与说明（未实现标「后续版本」）。 */
  const handleHelpCommand = (raw: string): void => {
    if (rejectUnexpectedArgs("help", raw)) return;
    const hc = copy.help;
    const lines: string[] = [hc.header(SLASH_COMMANDS.length)];
    for (const def of SLASH_COMMANDS) {
      lines.push(hc.line(def.name, def.description, def.status === "planned"));
    }
    addEntry(createNoticeNode(theme, lines.join("\n"), "info"));
    forcePaint();
  };

  /** `/hotkeys`：键盘快捷键说明。 */
  const handleHotkeysCommand = (raw: string): void => {
    if (rejectUnexpectedArgs("hotkeys", raw)) return;
    const lines: string[] = [copy.hotkeys.header, ...copy.hotkeys.lines];
    addEntry(createNoticeNode(theme, lines.join("\n"), "info"));
    forcePaint();
  };

  /** `/quit`：优雅退出（等同 Ctrl+Q）。 */
  const handleQuitCommand = (raw: string): void => {
    if (rejectUnexpectedArgs("quit", raw, copy.quit.usage)) return;
    void stop(0);
  };

  /** 开始一个用户回合（普通提交与 `/retry` 共用；写入会话链由引擎负责）。 */
  const startUserTurn = (text: string): void => {
    addEntry(createUserMessageNode(theme, text));
    // 回合开始前注入的块（AGENTS/persona）插在用户消息之前，保持会话树顺序一致。
    pendingUserIndex = entries.peek().length - 1;
    const controller = new AbortController();
    activeAbort = controller;
    lastIdleCtrlCAt = 0;
    currentText = undefined;
    currentThinking = undefined;
    toolStates = new Map();
    busy.set(true);
    forcePaint();
    void runAgentTurn(text, controller);
  };

  /** `/retry`：重试上一条用户请求（同一内容重新跑一回合；可取消；空会话中文提示）。 */
  const handleRetryCommand = (raw: string): void => {
    if (rejectUnexpectedArgs("retry", raw, copy.retry.usage)) return;
    if (session === undefined) {
      addEntry(createNoticeNode(theme, copy.retry.noSession, "error"));
      forcePaint();
      return;
    }
    const branch = session.currentBranch();
    let lastUserContent: string | undefined;
    for (let index = branch.length - 1; index >= 0; index -= 1) {
      const record = branch[index]!;
      if (record.role === "user") {
        lastUserContent = record.content;
        break;
      }
    }
    if (lastUserContent === undefined || lastUserContent.trim().length === 0) {
      addEntry(createNoticeNode(theme, copy.retry.empty, "warning"));
      forcePaint();
      return;
    }
    startUserTurn(lastUserContent);
  };

  /**
   * 统一 slash 命令派发（面板与文本回车共用）：
   * 24 条注册命令 + `/reload` 隐藏兼容别名；v1 的 24 条均已实现（ticket 12 起含 /mcp）。
   */
  const dispatchSlashInput = (parsed: ParsedSlashInput, canonicalRaw: string): void => {
    const name = parsed.name;
    const args = parsed.args;
    switch (name) {
      case "help":
        handleHelpCommand(canonicalRaw);
        return;
      case "hotkeys":
        handleHotkeysCommand(canonicalRaw);
        return;
      case "model":
        handleModelCommand(canonicalRaw);
        return;
      case "effort":
        handleEffortCommand(canonicalRaw);
        return;
      case "tools":
        handleToolsCommand(canonicalRaw);
        return;
      case "skills":
        handleSkillsCommand(canonicalRaw);
        return;
      case "mcp":
        handleMcpCommand(canonicalRaw);
        return;
      case "settings":
        handleSettingsCommand(canonicalRaw);
        return;
      case "system":
        if (args.length > 0) {
          addEntry(createNoticeNode(theme, copy.slash.notices.unexpectedArgs("system"), "warning"));
          forcePaint();
          return;
        }
        showSystemPrompt();
        return;
      case "persona":
        handlePersonaCommand(canonicalRaw);
        return;
      case "reload":
        if (args.length > 0) {
          addEntry(createNoticeNode(theme, copy.slash.notices.unexpectedArgs("reload"), "warning"));
          forcePaint();
          return;
        }
        handleReloadCommand();
        return;
      case "permissions":
        handlePermissionsCommand(canonicalRaw);
        return;
      case "compact":
        handleCompactCommand(canonicalRaw);
        return;
      case "context":
        handleContextCommand(canonicalRaw);
        return;
      case "usage":
        handleUsageCommand(canonicalRaw);
        return;
      case "new":
        handleNewCommand(canonicalRaw);
        return;
      case "session":
        handleSessionCommand(canonicalRaw);
        return;
      case "resume":
        handleResumeCommand(canonicalRaw);
        return;
      case "fork":
        handleForkCommand(canonicalRaw);
        return;
      case "tree":
        handleTreeCommand(canonicalRaw);
        return;
      case "rename":
        handleRenameCommand(canonicalRaw);
        return;
      case "export":
        handleExportCommand(canonicalRaw);
        return;
      case "copy":
        handleCopyCommand(canonicalRaw);
        return;
      case "retry":
        handleRetryCommand(canonicalRaw);
        return;
      case "quit":
        handleQuitCommand(canonicalRaw);
        return;
      default:
        addEntry(createNoticeNode(theme, copy.slash.notices.unknown(parsed.rawName), "error"));
        forcePaint();
    }
  };

  const submit = (): void => {
    if (busy.peek()) return;
    const text = draftText.peek();
    const trimmed = text.trim();
    if (trimmed.length === 0) return;
    applyDraft("", 0);
    paletteOpen.set(false);
    pendingUserIndex = -1;
    recordHistory(trimmed);
    // 文本 slash 命令（不发给模型、不落会话）：统一走 24 条命令注册表派发。
    const parsedSlash = parseSlashInput(trimmed);
    if (parsedSlash !== undefined) {
      const canonical = `/${parsedSlash.name}${parsedSlash.args.length > 0 ? ` ${parsedSlash.args}` : ""}`;
      dispatchSlashInput(parsedSlash, canonical);
      return;
    }
    // `!命令`：直接本地执行（不经模型、不走 provider），输出进独立 exec-run 卡片。
    if (trimmed.startsWith("!")) {
      runShellDirect(trimmed.slice(1).trim());
      return;
    }
    startUserTurn(text);
  };

  // 启动时若拿到的是既有会话（`sonar --resume`）：按当前分支重建 transcript 与状态行标题。
  if (session !== undefined && session.list().length > 0) {
    rebuildTranscript();
    addEntry(createNoticeNode(theme, copy.sessionResume.resumed(session.id, session.list().length), "info"));
  }
  refreshSessionLabel();

  const inputNode = new UiNode("input", {
    text: () => draftText(),
    cursor: () => draftCursor(),
    placeholder: () =>
      compacting()
        ? copy.composer.compactingPlaceholder
        : busy()
          ? copy.composer.busyPlaceholder
          : copy.composer.placeholder,
    prompt: [{ t: `${theme.symbols.symbol("nav.cursor")} `, s: "accent" }],
    grow: 1,
    onEdit: (edit: TextEdit) => {
      const line = draftText.peek();
      if (edit.len !== line.length) return;
      historyIndex = -1;
      historyDraft = "";
      applyDraft(`${line.slice(0, edit.from)}${edit.text}${line.slice(edit.to)}`, edit.cursor);
    },
    onKey: (key: KeyEvent) => {
      if (key.kind === "release") return false;
      if (key.id === "enter") {
        submit();
        return true;
      }
      return false;
    },
  });

  const brandNode = new UiNode(
    "canvas",
    { paint: (width: number) => paintBrand(theme, width) },
    "brand",
  );

  const statusNode = new UiNode(
    "canvas",
    {
      paint: (width: number) =>
        paintStatus(theme, width, cwd, currentModel(), statusSessionName(), statusContext(), {
          effort: effort(),
          ...(gitInfo !== undefined ? { git: gitInfo } : {}),
          ...(statusCostTokens() !== undefined ? { costTokens: statusCostTokens() } : {}),
        }),
    },
    "status",
  );

  const paletteNode = createSlashPaletteNode(theme, {
    open: () => paletteOpen(),
    query: () => draftText(),
    selectedIndex: () => paletteIndex(),
  });

  /**
   * composer 边框色（TUI-REPLICA-SPEC §3.4/§0-8 优先级）：
   * `!` bash / `$` python / `?` 或 `/btw` btw → vim（不做）→ sessionAccent →
   * 已设思考强度时用 thinking 色（off 回落到 sessionAccent）。
   */
  const inputBorderColor = (): string => {
    const text = draftText();
    if (text.startsWith("!")) return "bashMode";
    if (text.startsWith("$")) return "pythonMode";
    if (text.startsWith("?") || text.startsWith("/btw")) return "btwMode";
    const level = effort();
    if (level !== "off") return effortColorToken(level);
    return "borderAccent";
  };

  const composerNode = new UiNode(
    "col",
    {
      gap: "none",
      children: [
        new UiNode(
          "canvas",
          { paint: (width: number) => [borderRow(theme, width, "top", inputBorderColor())] },
          "composer-top",
        ),
        new UiNode(
          "row",
          {
            gap: "none",
            children: [
              new UiNode(
                "canvas",
                { paint: () => [sideBorder(theme, "left", inputBorderColor())], shrink: 0 },
                "composer-left",
              ),
              inputNode,
              new UiNode(
                "canvas",
                { paint: () => [sideBorder(theme, "right", inputBorderColor())], shrink: 0 },
                "composer-right",
              ),
            ],
          },
          "composer-input",
        ),
        new UiNode(
          "canvas",
          { paint: (width: number) => [borderRow(theme, width, "bottom", inputBorderColor())] },
          "composer-bottom",
        ),
      ],
    },
    "composer",
  );

  const surface = createSurface(() => ({
    main: () => [brandNode, ...entries()],
    dock: new UiNode("col", { gap: "none", children: [paletteNode, statusNode, composerNode] }, "dock"),
  }));
  surface.focus(inputNode);

  let exitResolve: ((code: number) => void) | undefined;
  const exited = new Promise<number>(resolve => {
    exitResolve = resolve;
  });
  let stopping: Promise<void> | undefined;

  const stop = (code = 0): Promise<void> => {
    if (stopping) return stopping;
    stopped = true;
    const controller = activeAbort;
    if (controller !== undefined && !controller.signal.aborted) controller.abort();
    settlePendingApproval(false, "cancelled");
    stopping = (async () => {
      try {
        await hostRef?.stop();
      } finally {
        exitResolve?.(code);
      }
    })();
    return stopping;
  };

  const host = await startHost({
    surface,
    theme: () => theme,
    title: copy.windowTitle,
    screen: () => "fullscreen",
    exitTranscript: () => false,
    // 审批卡片挂起时先截获按键：y 允许 / n 或 Enter 拒绝 / Esc 或 Ctrl+C 取消当前回合；
    // 其它键吞掉（避免写进输入框）。
    intercept: event => {
      if (event.type !== "key") return false;
      const key = event.key;
      if (key.kind === "release") return false;
      if (pendingApproval !== undefined) {
        if (key.id === "ctrl+q") {
          void stop(0);
          return true;
        }
        if (key.id === "escape" || key.id === "ctrl+c") {
          abortActiveTurn();
          return true;
        }
        if (key.id === "y" || key.id === "shift+y") {
          pendingApproval.finish(true, "allowed");
          return true;
        }
        if (key.id === "n" || key.id === "shift+n" || key.id === "enter") {
          pendingApproval.finish(false, "denied");
          return true;
        }
        return true;
      }
      // slash 面板打开时截获导航键（输入框保持焦点，字符键照常打进输入框实时过滤）。
      if (paletteOpen()) {
        if (key.id === "up") {
          movePalette(-1);
          return true;
        }
        if (key.id === "down") {
          movePalette(1);
          return true;
        }
        if (key.id === "enter") {
          executePaletteSelection();
          return true;
        }
        if (key.id === "tab") {
          completePaletteSelection();
          return true;
        }
        if (key.id === "escape") {
          closePalette(true);
          return true;
        }
      } else if (key.id === "up" || key.id === "down") {
        // 非面板态：↑↓ 浏览输入历史（不让 input widget 把它当成光标移动）。
        return key.id === "up" ? historyUp() : historyDown();
      }
      return false;
    },
    onKey: key => {
      if (key.kind === "release") return false;
      if (key.id === "ctrl+c") {
        // TUI-REPLICA-SPEC §3.4：回合进行中首次 Ctrl+C 只中断当前回合；非运行态双击退出。
        if (busy.peek()) {
          abortActiveTurn();
          return true;
        }
        const now = Date.now();
        if (now - lastIdleCtrlCAt <= CTRL_C_EXIT_WINDOW_MS) {
          void stop(0);
          return true;
        }
        lastIdleCtrlCAt = now;
        addEntry(createNoticeNode(theme, copy.composer.ctrlCExitHint, "warning"));
        forcePaint();
        return true;
      }
      if (key.id === "ctrl+q") {
        void stop(0);
        return true;
      }
      if (key.id === "ctrl+o") {
        expanded.update(value => !value);
        hostRef?.requestFrame();
        return true;
      }
      if (key.id === "escape") {
        if (paletteOpen()) {
          closePalette(true);
          return true;
        }
        if (busy.peek()) {
          abortActiveTurn();
          return true;
        }
        return false;
      }
      return false;
    },
  });
  hostRef = host;
  // Input 接管焦点后，截断的信号已由 surface.focus 设置；确保初始帧立即呈现。
  host.presentNow();

  return {
    host,
    surface,
    waitForExit: () => exited,
    stop,
  };
}

/** 运行声呐 TUI 直到用户退出，返回进程退出码（Ctrl+C / Ctrl+Q 退出）。 */
export async function runSonarTui(options: SonarTuiOptions = {}): Promise<number> {
  const app = await startSonarTui(options);
  try {
    return await app.waitForExit();
  } finally {
    await app.stop();
  }
}
