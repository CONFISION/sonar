/**
 * Skill（ticket 11 / spec 故事 43 / ADR-0002 / ADR-0005 / ADR-0008）：
 *
 * 发现：
 * - 项目 `<cwd>/.sonar/skills/<name>/SKILL.md`；
 * - 全局 `$SONAR_HOME/skills/<name>/SKILL.md`；
 * - 同名时**项目覆盖全局**（技能名 = 技能目录名，与 SKILL.md 所在目录同名；路径安全锚定在目录名上）。
 *
 * 平时只露名称 + 一句话描述：
 * - 目录以注入块（`injected` / `kind="skills"`）进入会话树（不是 system；system 仍逐字节只来自 SYSTEM.md）；
 * - 全文（SKILL.md 原文）只在模型调用 `skill` 工具（或 TUI `/skills <name>`）时读取并作为工具结果进入上下文。
 * - 目录内容变化时下一回合追加新注入块（旧块保留），与 AGENTS 的刷新机制一致。
 *
 * 兼容开放 Agent Skills 的 frontmatter（`---` 包裹的 YAML 子集）：
 * 取 `name` / `description`；支持单/双引号（含转义）、冒号值、块标量（`|` / `>` 及 `-`/`+` 修饰）、
 * 缩进续行、整行注释与未知字段（含嵌套块）跳过。缺 frontmatter / 结构错误 / 缺 description /
 * 目录缺 SKILL.md 的候选会被跳过并记录中文诊断，绝不使整个扫描崩溃。
 */
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import type { ToolDefinition, ToolResult } from "./types.ts";

export const SKILL_FILE_NAME = "SKILL.md";
export const SKILLS_DIR_NAME = "skills";
export const SKILL_TOOL_NAME = "skill";
export const SKILL_CATALOG_LABEL = "技能目录";

export const SKILL_TOOL_DESCRIPTION =
  "加载已发现技能的完整说明（SKILL.md 原文）。技能目录里平时只有名称与描述；" +
  "需要某个技能的具体步骤时，用参数 name 指定技能名并按需加载全文。";

export const SKILL_TOOL_PARAMETERS: Record<string, unknown> = {
  type: "object",
  properties: {
    name: { type: "string", description: "技能名（技能目录中的名称，即 <name>/SKILL.md 的目录名）" },
  },
  required: ["name"],
  additionalProperties: false,
};

/** 技能目录注入块的固定头部（可见于会话树 / TUI 注入块 / `--json` 事件，不是 system 提示词）。 */
export const SKILL_CATALOG_HEADER =
  `可用技能目录（仅名称与描述，未含全文；需要完整说明时调用 ${SKILL_TOOL_NAME} 工具并传入 name）：`;

export type SkillScope = "project" | "global";

/** 已发现技能：只有名称 + 描述 + 来源/路径（全文不在这里，按需 loadSkill 读取）。 */
export interface SkillEntry {
  /** 技能名 = 目录名（项目覆盖全局时以项目为准）。 */
  readonly name: string;
  /** 一句话描述（frontmatter 的 description，已把换行压成空格）。 */
  readonly description: string;
  readonly scope: SkillScope;
  /** SKILL.md 的绝对路径。 */
  readonly path: string;
  /** 技能目录 `<...>/skills/<name>`。 */
  readonly dir: string;
}

/** 发现过程中的中文诊断（坏文件/坏 frontmatter 等；只给人看，不注入模型上下文）。 */
export interface SkillDiagnostic {
  readonly path: string;
  readonly scope: SkillScope;
  readonly message: string;
}

export interface SkillDiscoveryResult {
  readonly skills: SkillEntry[];
  readonly diagnostics: SkillDiagnostic[];
}

export interface SkillPathsOptions {
  cwd: string;
  sonarHome: string;
}

/**
 * 技能名合法字符：Unicode 字母/数字/下划线/连字符开头，后接字母/数字/点/下划线/连字符。
 * 禁止路径分隔符、禁止点开头（`..` 之类的路径穿越一律拒绝）。
 */
const SKILL_NAME_PATTERN = /^[\p{L}\p{N}_-][\p{L}\p{N}._-]*$/u;

export function isValidSkillName(name: string): boolean {
  return name.length > 0 && name.length <= 200 && SKILL_NAME_PATTERN.test(name);
}

function fsErrorCode(error: unknown): string | undefined {
  return (error as { code?: string } | null)?.code;
}

function isMissingError(error: unknown): boolean {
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

// ---------------------------------------------------------------------------
// frontmatter 解析（YAML 子集）
// ---------------------------------------------------------------------------

export interface SkillFrontmatter {
  /** frontmatter 的 name（缺失时不设置）。 */
  readonly name?: string;
  /** frontmatter 的 description（缺失/空白时不设置）。 */
  readonly description?: string;
  /** 所有解析到的顶层标量字段（含 name/description 与未知字段，便于诊断/扩展）。 */
  readonly fields: Readonly<Record<string, string>>;
}

export type SkillFrontmatterResult =
  | { readonly ok: true; readonly frontmatter: SkillFrontmatter; readonly body: string }
  | { readonly ok: false; readonly error: string };

function leadingWhitespace(line: string): string {
  const match = /^[ \t]*/.exec(line);
  return match === null ? "" : match[0];
}

function isEmptyOrCommentLine(line: string): boolean {
  const trimmed = line.trim();
  return trimmed.length === 0 || trimmed.startsWith("#");
}

/** 普通标量里按 YAML 规则剥同行注释：`#` 前是空白（或行首）才起注释作用。 */
function stripPlainComment(value: string): string {
  for (let index = 0; index < value.length; index += 1) {
    if (value[index] !== "#") continue;
    const previous = index > 0 ? value[index - 1] : undefined;
    if (previous === undefined || previous === " " || previous === "\t") {
      return value.slice(0, index).trimEnd();
    }
  }
  return value.trim();
}

function checkQuotedTrailing(rest: string): string | undefined {
  const trimmed = rest.trim();
  if (trimmed.length === 0 || trimmed.startsWith("#")) return undefined;
  return `引号后有多余内容：${trimmed}`;
}

function parseDoubleQuoted(text: string): { ok: true; value: string; rest: string } | { ok: false; error: string } {
  let out = "";
  let index = 1;
  while (index < text.length) {
    const ch = text[index]!;
    if (ch === "\\") {
      const next = text[index + 1];
      if (next === undefined) return { ok: false, error: "双引号字符串以反斜杠结尾" };
      index += 2;
      switch (next) {
        case "n":
          out += "\n";
          break;
        case "r":
          out += "\r";
          break;
        case "t":
          out += "\t";
          break;
        case "b":
          out += "\b";
          break;
        case "f":
          out += "\f";
          break;
        case "0":
          out += "\0";
          break;
        case '"':
          out += '"';
          break;
        case "/":
          out += "/";
          break;
        case "\\":
          out += "\\";
          break;
        case "u":
        case "x": {
          const width = next === "u" ? 4 : 2;
          const hex = text.slice(index, index + width);
          if (!new RegExp(`^[0-9a-fA-F]{${width}}$`).test(hex)) {
            return { ok: false, error: `\\${next} 转义需要 ${width} 位十六进制` };
          }
          out += String.fromCharCode(Number.parseInt(hex, 16));
          index += width;
          break;
        }
        case "U": {
          const hex = text.slice(index, index + 8);
          if (!/^[0-9a-fA-F]{8}$/.test(hex)) return { ok: false, error: "\\U 转义需要 8 位十六进制" };
          out += String.fromCodePoint(Number.parseInt(hex, 16));
          index += 8;
          break;
        }
        default:
          // 未知转义宽容处理：丢掉反斜杠保留字符本身。
          out += next;
          break;
      }
      continue;
    }
    if (ch === '"') return { ok: true, value: out, rest: text.slice(index + 1) };
    out += ch;
    index += 1;
  }
  return { ok: false, error: "双引号字符串未闭合" };
}

function parseSingleQuoted(text: string): { ok: true; value: string; rest: string } | { ok: false; error: string } {
  let out = "";
  let index = 1;
  while (index < text.length) {
    const ch = text[index]!;
    if (ch === "'") {
      if (text[index + 1] === "'") {
        out += "'";
        index += 2;
        continue;
      }
      return { ok: true, value: out, rest: text.slice(index + 1) };
    }
    out += ch;
    index += 1;
  }
  return { ok: false, error: "单引号字符串未闭合" };
}

type ChompMode = "clip" | "strip" | "keep";

function foldBlockLines(lines: readonly string[]): string {
  let out = "";
  let pendingNewlines = 0;
  for (const line of lines) {
    if (line.length === 0) {
      pendingNewlines += 1;
      continue;
    }
    if (out.length > 0) {
      out += pendingNewlines > 0 ? "\n".repeat(pendingNewlines) : " ";
    }
    out += line;
    pendingNewlines = 0;
  }
  return out;
}

function applyChomp(body: string, chomp: ChompMode): string {
  const stripped = body.replace(/\n+$/, "");
  if (chomp === "strip") return stripped;
  if (chomp === "keep") return body.length > 0 ? `${body}\n` : "";
  return stripped.length > 0 ? `${stripped}\n` : "";
}

/**
 * 解析 SKILL.md 的 frontmatter（`---` 包裹的 YAML 子集）。
 * 返回 `{ ok:false, error }` 时带中文诊断（不含路径，由调用方拼上路径）。
 */
export function parseSkillFrontmatter(source: string): SkillFrontmatterResult {
  const text = source.startsWith("\uFEFF") ? source.slice(1) : source;
  const lines = text.split(/\r\n|\r|\n/);
  if (lines.length === 0 || lines[0]!.trim() !== "---") {
    return { ok: false, error: "缺少 frontmatter：文件须以 --- 包裹的 YAML 头部开始" };
  }
  let end = -1;
  for (let index = 1; index < lines.length; index += 1) {
    const trimmed = lines[index]!.trim();
    if (trimmed === "---" || trimmed === "...") {
      end = index;
      break;
    }
  }
  if (end < 0) return { ok: false, error: "frontmatter 未闭合：缺少结束的 --- 行" };

  const headerLines = lines.slice(1, end);
  const fields = new Map<string, string>();
  let index = 0;
  while (index < headerLines.length) {
    const line = headerLines[index]!;
    const lineNo = index + 2; // 文件真实行号（第 1 行是开头的 ---）
    if (isEmptyOrCommentLine(line)) {
      index += 1;
      continue;
    }
    if (leadingWhitespace(line).length > 0) {
      return { ok: false, error: `第 ${lineNo} 行缩进非法：顶层键不得缩进` };
    }
    const match = /^([^\s:][^:]*?)\s*:(.*)$/.exec(line);
    if (match === null) {
      return { ok: false, error: `第 ${lineNo} 行不是合法的 key: value：${line.trim().slice(0, 80)}` };
    }
    const key = match[1]!.trim();
    if (!/^[A-Za-z0-9_][A-Za-z0-9_.-]*$/.test(key)) {
      return { ok: false, error: `第 ${lineNo} 行键名非法：${key.slice(0, 80)}` };
    }
    const raw = match[2]!.trim();
    const known = key === "name" || key === "description";

    // 块标量：| / > 可选 -/+ 与缩进指示数字（后面可带注释）。
    if (raw.startsWith("|") || raw.startsWith(">")) {
      const marker = raw.replace(/[ \t]+#.*$/, "").trim();
      const markerMatch = /^([|>])([+-]?)(\d*)$/.exec(marker);
      if (markerMatch === null) {
        return { ok: false, error: `第 ${lineNo} 行块标量标记非法：${raw.slice(0, 40)}` };
      }
      const style = markerMatch[1]!;
      const chomp: ChompMode = markerMatch[2] === "-" ? "strip" : markerMatch[2] === "+" ? "keep" : "clip";
      const explicitIndent = markerMatch[3] !== "" ? Number.parseInt(markerMatch[3]!, 10) : undefined;
      let cursor = index + 1;
      const blockLines: string[] = [];
      while (cursor < headerLines.length) {
        const next = headerLines[cursor]!;
        if (next.trim().length === 0) {
          blockLines.push("");
          cursor += 1;
          continue;
        }
        if (leadingWhitespace(next).length === 0) break;
        blockLines.push(next);
        cursor += 1;
      }
      const indents = blockLines
        .filter((item) => item.trim().length > 0)
        .map((item) => leadingWhitespace(item).length);
      const baseIndent = explicitIndent ?? (indents.length > 0 ? Math.min(...indents) : 0);
      const contentLines = blockLines.map((item) =>
        item.trim().length === 0 ? "" : item.slice(Math.min(baseIndent, leadingWhitespace(item).length)),
      );
      const body = style === "|" ? contentLines.join("\n") : foldBlockLines(contentLines);
      fields.set(key, applyChomp(body, chomp));
      index = cursor;
      continue;
    }

    // 带引号标量：单/双引号（含转义与 `#` 注释尾部）。
    if (raw.startsWith('"') || raw.startsWith("'")) {
      const parsed = raw.startsWith('"') ? parseDoubleQuoted(raw) : parseSingleQuoted(raw);
      if (!parsed.ok) return { ok: false, error: `第 ${lineNo} 行${parsed.error}` };
      const trailing = checkQuotedTrailing(parsed.rest);
      if (trailing !== undefined) return { ok: false, error: `第 ${lineNo} 行${trailing}` };
      fields.set(key, parsed.value);
      index += 1;
      continue;
    }

    // 普通标量（可含缩进续行；已知字段才折叠续行，未知字段跳过嵌套块）。
    const plain = stripPlainComment(raw);
    let cursor = index + 1;
    if (known) {
      const pieces: string[] = plain.length > 0 ? [plain] : [];
      while (cursor < headerLines.length) {
        const next = headerLines[cursor]!;
        if (next.trim().length === 0) {
          // 空行只有在其后仍有缩进续行时才继续；否则结束本标量。
          let lookahead = cursor;
          while (lookahead < headerLines.length && headerLines[lookahead]!.trim().length === 0) lookahead += 1;
          if (lookahead < headerLines.length && leadingWhitespace(headerLines[lookahead]!).length > 0) {
            cursor = lookahead;
            continue;
          }
          break;
        }
        if (leadingWhitespace(next).length === 0) break;
        const trimmed = stripPlainComment(next.trim());
        if (trimmed.length > 0) pieces.push(trimmed);
        cursor += 1;
      }
      fields.set(key, pieces.join(" "));
      index = cursor;
      continue;
    }
    fields.set(key, plain);
    // 未知字段：静默跳过其后缩进的嵌套块（如 metadata: 下的子键/列表）。
    while (cursor < headerLines.length) {
      const next = headerLines[cursor]!;
      if (next.trim().length === 0) {
        cursor += 1;
        continue;
      }
      if (leadingWhitespace(next).length === 0) break;
      cursor += 1;
    }
    index = cursor;
  }

  const rawName = fields.get("name")?.trim();
  const rawDescription = fields.get("description");
  const record: Record<string, string> = {};
  for (const [key, value] of fields) record[key] = value;
  const frontmatter: SkillFrontmatter = {
    ...(rawName !== undefined && rawName.length > 0 ? { name: rawName } : {}),
    ...(rawDescription !== undefined && rawDescription.trim().length > 0 ? { description: rawDescription } : {}),
    fields: record,
  };
  return { ok: true, frontmatter, body: lines.slice(end + 1).join("\n") };
}

/** 把描述压成一句话（换行/连续空白折叠为单个空格）。 */
export function oneLineDescription(description: string): string {
  return description.replace(/\s+/g, " ").trim();
}

// ---------------------------------------------------------------------------
// 发现（项目 + 全局；同名项目覆盖全局）
// ---------------------------------------------------------------------------

function skillScopes(options: SkillPathsOptions): readonly { scope: SkillScope; root: string }[] {
  return [
    { scope: "global", root: join(options.sonarHome, SKILLS_DIR_NAME) },
    { scope: "project", root: join(options.cwd, ".sonar", SKILLS_DIR_NAME) },
  ];
}

/** 技能源目录路径（供 TUI 提示用，与 discoverSkills 同一套规则）。 */
export function skillRootPaths(options: SkillPathsOptions): { project: string; global: string } {
  return {
    project: join(options.cwd, ".sonar", SKILLS_DIR_NAME),
    global: join(options.sonarHome, SKILLS_DIR_NAME),
  };
}

/**
 * 发现全部技能：先扫全局 `$SONAR_HOME/skills/`，再扫项目 `<cwd>/.sonar/skills/`；
 * 同名技能项目覆盖全局。每个 `<dir>/SKILL.md` 单独解析，坏的跳过并记诊断，不影响其它技能。
 * 结果按技能名排序（稳定顺序，便于注入块内容做变更检测）。
 */
export function discoverSkills(options: SkillPathsOptions): SkillDiscoveryResult {
  const diagnostics: SkillDiagnostic[] = [];
  const skills = new Map<string, SkillEntry>();
  const diagnose = (scope: SkillScope, path: string, message: string): void => {
    diagnostics.push({ scope, path, message });
  };

  for (const { scope, root } of skillScopes(options)) {
    let entries;
    try {
      entries = readdirSync(root, { withFileTypes: true });
    } catch (error) {
      if (isMissingError(error)) continue;
      diagnose(scope, root, `无法读取技能目录：${root}（${describeFsError(error)}）`);
      continue;
    }
    const names = entries
      .map((entry) => entry.name)
      .filter((name) => !name.startsWith("."))
      .sort((a, b) => a.localeCompare(b, "en"));
    for (const name of names) {
      const dir = join(root, name);
      let dirStats;
      try {
        dirStats = statSync(dir);
      } catch (error) {
        if (!isMissingError(error)) diagnose(scope, dir, `无法访问技能目录：${dir}（${describeFsError(error)}）`);
        continue;
      }
      // 只认子目录；散文件（README.md 等）静默忽略（也可能是符号链接指向目录：statSync 已跟随）。
      if (!dirStats.isDirectory()) continue;
      if (!isValidSkillName(name)) {
        diagnose(
          scope,
          dir,
          `技能目录名非法：${name}（仅允许字母、数字、下划线、连字符与点，且不能以点开头）`,
        );
        continue;
      }
      const skillPath = join(dir, SKILL_FILE_NAME);
      let content: string;
      try {
        const fileStats = statSync(skillPath);
        if (!fileStats.isFile()) {
          diagnose(scope, skillPath, `技能目录缺少 SKILL.md（同名路径不是普通文件）：${skillPath}`);
          continue;
        }
        content = readFileSync(skillPath, "utf8");
      } catch (error) {
        if (isMissingError(error)) {
          diagnose(scope, dir, `技能目录缺少 SKILL.md：${dir}`);
        } else {
          diagnose(scope, skillPath, `无法读取技能文件：${skillPath}（${describeFsError(error)}）`);
        }
        continue;
      }
      const parsed = parseSkillFrontmatter(content);
      if (!parsed.ok) {
        diagnose(scope, skillPath, `技能 frontmatter 无效（${parsed.error}）：${skillPath}`);
        continue;
      }
      const description = parsed.frontmatter.description !== undefined
        ? oneLineDescription(parsed.frontmatter.description)
        : "";
      if (description.length === 0) {
        diagnose(scope, skillPath, `技能缺少 description：${skillPath}`);
        continue;
      }
      const declaredName = parsed.frontmatter.name;
      if (declaredName !== undefined && declaredName !== name) {
        // 技能名以目录名为准（路径安全锚点）；不一致时给出可诊断提示但不丢弃该技能。
        diagnose(
          scope,
          skillPath,
          `SKILL.md 的 name（${declaredName}）与目录名（${name}）不一致，已按目录名 ${name} 注册：${skillPath}`,
        );
      }
      // 项目在后扫描：同名时覆盖全局（项目优先）。
      skills.set(name, { name, description, scope, path: skillPath, dir });
    }
  }

  return {
    skills: [...skills.values()].sort((a, b) => a.name.localeCompare(b.name, "en")),
    diagnostics,
  };
}

/** 技能目录注入块正文（只有名称 + 描述；空列表返回 undefined，不注入）。 */
export function formatSkillCatalog(skills: readonly SkillEntry[]): string | undefined {
  if (skills.length === 0) return undefined;
  const lines = [SKILL_CATALOG_HEADER];
  for (const skill of [...skills].sort((a, b) => a.name.localeCompare(b.name, "en"))) {
    lines.push(`- ${skill.name}：${skill.description}`);
  }
  return lines.join("\n");
}

export type LoadSkillResult =
  | { readonly ok: true; readonly skill: SkillEntry; readonly content: string }
  | { readonly ok: false; readonly error: string };

/**
 * 按技能名按需加载 SKILL.md 全文（模型工具与 TUI `/skills <name>` 共用）：
 * 重新发现并校验名称（非法名一律拒绝，防路径穿越），再读文件原文。
 */
export function loadSkill(options: { cwd: string; sonarHome: string; name: string }): LoadSkillResult {
  const name = options.name.trim();
  if (!isValidSkillName(name)) {
    return {
      ok: false,
      error: `非法的技能名：${JSON.stringify(options.name)}（不能包含路径分隔符，且不能以点开头）。`,
    };
  }
  const { skills } = discoverSkills({ cwd: options.cwd, sonarHome: options.sonarHome });
  const skill = skills.find((item) => item.name === name);
  if (skill === undefined) {
    const names = skills.map((item) => item.name);
    return {
      ok: false,
      error: `未找到技能：${name}。` + (names.length > 0 ? `已发现技能：${names.join("、")}。` : "当前未发现任何技能。"),
    };
  }
  try {
    const stats = statSync(skill.path);
    if (!stats.isFile()) return { ok: false, error: `技能文件不是普通文件：${skill.path}` };
    const content = readFileSync(skill.path, "utf8");
    return { ok: true, skill, content };
  } catch (error) {
    return { ok: false, error: `无法读取技能文件：${skill.path}（${describeFsError(error)}）` };
  }
}

/** 内置 `skill` 工具：模型按需把某个技能的 SKILL.md 全文读进工具结果（下一轮上下文）。 */
export function createSkillTool(options: { cwd: string; sonarHome: string }): ToolDefinition {
  return {
    name: SKILL_TOOL_NAME,
    description: SKILL_TOOL_DESCRIPTION,
    parameters: SKILL_TOOL_PARAMETERS,
    execute(args: Record<string, unknown>): ToolResult {
      const raw = args["name"];
      if (typeof raw !== "string" || raw.trim().length === 0) {
        return { ok: false, content: "参数 name 必须是非空字符串（要加载的技能名）。" };
      }
      const result = loadSkill({ cwd: options.cwd, sonarHome: options.sonarHome, name: raw });
      if (!result.ok) return { ok: false, content: result.error };
      // 全文原样作为工具结果送回（下一请求即进入上下文；含 frontmatter 与正文）。
      return { ok: true, content: result.content };
    },
  };
}
