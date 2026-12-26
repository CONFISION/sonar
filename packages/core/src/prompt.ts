/**
 * 提示词三层（ticket 07 / ADR-0005 / ADR-0002）：
 *
 * - SYSTEM：只来自 SYSTEM.md，按目录隔离就近优先——项目 `<cwd>/.sonar/SYSTEM.md`
 *   存在就用它（不拼全局）；否则 `$SONAR_HOME/SYSTEM.md`；都没有 → 无 system。
 *   逐字节读入原文，不 trim、不包 header。
 * - AGENTS：`$SONAR_HOME/AGENTS.md`（全局）先、`<cwd>/AGENTS.md`（工作区根）后；
 *   不扫 `.sonar/AGENTS.md`，也不扫任何子目录。内容作为注入块进入会话树。
 * - persona：只从项目 `<cwd>/.sonar/personas/<name>.md` 读取；无全局、无默认。
 *
 * 本模块只做「读取 + 解析」与注入块写入；把注入块放进模型上下文的逻辑在 agent.ts。
 * 提示词零内嵌红线：这里不产出任何代码内提示词文本。
 */
import { readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import type { InjectionKind } from "./types.ts";
import type { SessionRecord, SessionStore } from "./session.ts";

export interface PromptPathsOptions {
  /** 工作目录（决定项目级 .sonar/ 与工作区根 AGENTS.md）。 */
  cwd: string;
  /** $SONAR_HOME（默认 ~/.sonar 的配置目录）。 */
  sonarHome: string;
}

function expandHome(value: string): string {
  if (value === "~") return homedir();
  if (value.startsWith("~/") || value.startsWith("~\\")) return join(homedir(), value.slice(2));
  return value;
}

/** 解析声呐配置目录（与 cli 的 resolveSonarHome 同一套语义：SONAR_HOME 可覆盖，默认 ~/.sonar）。 */
export function resolveSonarHome(env: Readonly<Record<string, string | undefined>> = process.env): string {
  const raw = env["SONAR_HOME"]?.trim();
  if (!raw) return join(homedir(), ".sonar");
  return resolve(expandHome(raw));
}

/** 提示词文件读取错误（中文消息，含路径；不是原生 fs 栈）。 */
export class PromptError extends Error {
  readonly path: string;

  constructor(path: string, message: string) {
    super(message);
    this.name = "PromptError";
    this.path = path;
  }
}

function fsErrorCode(error: unknown): string | undefined {
  return (error as { code?: string } | null)?.code;
}

function isMissingPathError(error: unknown): boolean {
  const code = fsErrorCode(error);
  return code === "ENOENT" || code === "ENOTDIR";
}

function describeFsError(error: unknown): string {
  const code = fsErrorCode(error);
  if (code === "EACCES" || code === "EPERM") return "权限不足";
  if (code === "ENOENT") return "文件不存在";
  if (code === "EISDIR") return "路径是目录";
  if (code === "ENOTDIR") return "路径中的父级不是目录";
  return error instanceof Error ? error.message : String(error);
}

function promptReadError(path: string, error: unknown): PromptError {
  return new PromptError(path, `无法读取提示词文件：${path}\n${describeFsError(error)}`);
}

/** 读取普通文件原文（逐字节 utf8，不做任何 trim/改写）；不存在或非普通文件返回 undefined。 */
function readExactFile(path: string): string | undefined {
  let stats: ReturnType<typeof statSync>;
  try {
    stats = statSync(path);
  } catch (error) {
    if (isMissingPathError(error)) return undefined;
    throw promptReadError(path, error);
  }
  if (!stats.isFile()) return undefined;
  try {
    return readFileSync(path, "utf8");
  } catch (error) {
    if (isMissingPathError(error)) return undefined;
    throw promptReadError(path, error);
  }
}

export interface SystemPromptSource {
  /** project = 项目 `.sonar/SYSTEM.md`；global = `$SONAR_HOME/SYSTEM.md`。 */
  readonly kind: "project" | "global";
  readonly path: string;
  /** SYSTEM.md 原文（逐字节，不 trim、不包 header）。 */
  readonly content: string;
}

/**
 * 解析实际要发送的 system prompt：
 * 项目 `.sonar/SYSTEM.md` → 全局 `$SONAR_HOME/SYSTEM.md` → 都没有返回 undefined。
 * 只有 SYSTEM.md 构成 system；绝不附加 AGENTS/persona/代码内文本。
 */
export function resolveSystemPrompt(options: PromptPathsOptions): SystemPromptSource | undefined {
  const projectPath = join(options.cwd, ".sonar", "SYSTEM.md");
  const projectContent = readExactFile(projectPath);
  if (projectContent !== undefined) {
    return { kind: "project", path: projectPath, content: projectContent };
  }
  const globalPath = join(options.sonarHome, "SYSTEM.md");
  const globalContent = readExactFile(globalPath);
  if (globalContent !== undefined) {
    return { kind: "global", path: globalPath, content: globalContent };
  }
  return undefined;
}

/** 注入块标签（落盘会话记录 / TUI 展示共用，避免多处拼字面量）。 */
export const AGENTS_LABELS = {
  global: "AGENTS.md（全局）",
  workspace: "AGENTS.md（工作区）",
} as const;

export interface AgentsSource {
  readonly scope: "global" | "workspace";
  readonly label: string;
  readonly path: string;
  readonly content: string;
}

/**
 * 收集 AGENTS 源：全局 `$SONAR_HOME/AGENTS.md` 先，工作区根 `<cwd>/AGENTS.md` 后。
 * 不读 `<cwd>/.sonar/AGENTS.md`，也不递归子目录；空内容（仅空白）不注入。
 */
export function collectAgentsSources(options: PromptPathsOptions): AgentsSource[] {
  const definitions: readonly { scope: "global" | "workspace"; path: string }[] = [
    { scope: "global", path: join(options.sonarHome, "AGENTS.md") },
    { scope: "workspace", path: join(options.cwd, "AGENTS.md") },
  ];
  const sources: AgentsSource[] = [];
  for (const definition of definitions) {
    const content = readExactFile(definition.path);
    if (content === undefined || content.trim().length === 0) continue;
    sources.push({
      scope: definition.scope,
      label: AGENTS_LABELS[definition.scope],
      path: definition.path,
      content,
    });
  }
  return sources;
}

/** 人设名允许字符：Unicode 字母/数字/下划线/连字符（后可含点与连字符），禁止路径分隔符与点开头。 */
const PERSONA_NAME_PATTERN = /^[\p{L}\p{N}_-][\p{L}\p{N}._-]*$/u;

/** 人设名是否合法（防止 ../ 之类的路径穿越；空名/非法字符一律拒绝）。 */
export function isValidPersonaName(name: string): boolean {
  return PERSONA_NAME_PATTERN.test(name);
}

/** 项目级人设文件路径：`<cwd>/.sonar/personas/<name>.md`（仅项目级，无全局）。 */
export function personaFilePath(cwd: string, name: string): string {
  return join(cwd, ".sonar", "personas", `${name}.md`);
}

export function personaLabel(name: string): string {
  return `人设：${name}`;
}

export interface PersonaSource {
  readonly name: string;
  readonly label: string;
  readonly path: string;
  readonly content: string;
}

/** 读取项目人设文件；非法名/不存在返回 undefined（不设全局、不设默认）。 */
export function resolvePersona(options: { cwd: string; name: string }): PersonaSource | undefined {
  if (!isValidPersonaName(options.name)) return undefined;
  const path = personaFilePath(options.cwd, options.name);
  const content = readExactFile(path);
  if (content === undefined) return undefined;
  return { name: options.name, label: personaLabel(options.name), path, content };
}

/** 在会话已有记录里找同一注入来源（kind + label）的最后一条注入块（用于变化检测）。 */
export function findLastInjected(
  records: readonly SessionRecord[],
  kind: InjectionKind,
  label: string,
): SessionRecord | undefined {
  for (let index = records.length - 1; index >= 0; index -= 1) {
    const record = records[index]!;
    if (record.role === "injected" && record.kind === kind && record.label === label) return record;
  }
  return undefined;
}

export type ReloadPersonaResult =
  | { readonly status: "missing" }
  | { readonly status: "unchanged"; readonly record: SessionRecord }
  | { readonly status: "appended"; readonly record: SessionRecord };

/**
 * `/reload` 的人设重载（ticket 07）：重新读项目人设文件；内容有变化（或此前尚未注入过）
 * 时在会话树末尾追加一条新的注入块（旧块保留）；内容相同则不重复追加。
 */
export function reloadPersonaInjection(
  session: SessionStore,
  options: { cwd: string; name: string },
): ReloadPersonaResult {
  const persona = resolvePersona(options);
  if (persona === undefined) return { status: "missing" };
  const last = findLastInjected(session.currentBranch(), "persona", persona.label);
  if (last !== undefined && last.content === persona.content) {
    return { status: "unchanged", record: last };
  }
  const record = session.append({
    role: "injected",
    kind: "persona",
    label: persona.label,
    content: persona.content,
  });
  return { status: "appended", record };
}
