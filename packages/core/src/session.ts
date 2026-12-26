/**
 * 会话存储：树形 append-only JSONL（ADR-0006 / ticket 08）。
 *
 * 每行一条消息记录：`{ type:"message", id, parentId, role, content, timestamp, ... }`。
 * 会话是一棵消息树：每条记录带 id 与 parentId；首条记录 parentId 为 null；
 * 写入只追加到文件末尾，绝不改写既有行；`/fork` 只是加一个新的叶子分支。
 *
 * 位置：`$SONAR_HOME/data/sessions/<project-slug>/<session-id>.jsonl`。
 * 会话标题等元数据存在同目录 `<session-id>.meta.json`（独立文件，绝不改写消息文件）。
 */
import { createHash, randomUUID } from "node:crypto";
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  renameSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { dirname, join, resolve } from "node:path";
import type { TokenUsage, ToolCall } from "@sonar/ai";
import type { InjectionKind } from "./types.ts";

/**
 * 会话记录角色：user / assistant / tool / injected。
 * 注入块（AGENTS / persona 上下文）用独立的 `injected` 角色，绝不写成 system（ADR-0005）。
 */
export const SESSION_ROLES = ["user", "assistant", "tool", "injected"] as const;
export type SessionRole = (typeof SESSION_ROLES)[number];

export interface SessionMessageInput {
  role: SessionRole;
  content: string;
  toolCalls?: ToolCall[];
  toolCallId?: string;
  /** 工具名（role=tool 时记录，便于展示）。 */
  name?: string;
  /** 工具结果是否成功（role=tool 时落盘；resume 后卡片可分辨成功/失败）。 */
  ok?: boolean;
  /** 工具结果是否为取消时补的「已中断」占位（role=tool 时落盘）。 */
  aborted?: boolean;
  usage?: TokenUsage;
  finishReason?: string;
  /** role=injected 时：注入块类别（agents / persona / skills / compaction）。 */
  kind?: InjectionKind;
  /** role=injected 时：可读标签（如「AGENTS.md（全局）」「人设：alice」「技能目录」「压缩摘要」）。 */
  label?: string;
  /**
   * role=injected 且 kind=compaction 时：压缩后保留段的起点记录 id（该节点到压缩摘要节点之间
   * 的记录保留在后续请求里；起点之前的旧历史被摘要替代但仍在树里可 /tree / 导出）。
   */
  keepFrom?: string;
  /**
   * 可选：显式指定父节点 id。
   * - 缺省：接到当前分支节点（`lastId()` / 当前叶子）之后；
   * - 显式 id：必须指向本会话已存在的节点（用于 `/fork` 开新叶子分支）；
   * - null：仅允许空会话创建根节点。
   */
  parentId?: string | null;
}

/** 会话文件里的一行（消息节点）。 */
export interface SessionRecord {
  type: "message";
  id: string;
  parentId: string | null;
  role: SessionRole;
  content: string;
  timestamp: string;
  toolCalls?: ToolCall[];
  toolCallId?: string;
  name?: string;
  ok?: boolean;
  aborted?: boolean;
  usage?: TokenUsage;
  finishReason?: string;
  kind?: InjectionKind;
  label?: string;
  keepFrom?: string;
}

export class SessionError extends Error {
  readonly path: string;

  constructor(filePath: string, message: string) {
    super(message);
    this.name = "SessionError";
    this.path = filePath;
  }
}

/** cwd → 安全的项目目录名：ASCII 小写 slug + 路径哈希（避免不同路径撞名）。 */
export function projectSlug(cwd: string): string {
  const normalized = resolve(cwd);
  const hash = createHash("sha256").update(normalized).digest("hex").slice(0, 8);
  const slug = normalized
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 48)
    .replace(/-+$/g, "");
  return `${slug.length > 0 ? slug : "project"}-${hash}`;
}

/** 由 dataDir（$SONAR_HOME/data）+ cwd + sessionId 得到会话文件路径。 */
export function sessionFilePath(options: { dataDir: string; cwd: string; sessionId: string }): string {
  return join(options.dataDir, "sessions", projectSlug(options.cwd), `${options.sessionId}.jsonl`);
}

/** 会话元数据（标题）文件路径：同目录 `<session-id>.meta.json`（独立于消息文件）。 */
export function sessionMetaFilePath(options: { dataDir: string; cwd: string; sessionId: string }): string {
  return join(options.dataDir, "sessions", projectSlug(options.cwd), `${options.sessionId}.meta.json`);
}

/** 合法 session id：字母数字开头，仅字母/数字/点/下划线/连字符；禁止路径穿越与空字符串。 */
const SESSION_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

export function isValidSessionId(sessionId: string): boolean {
  return SESSION_ID_PATTERN.test(sessionId) && sessionId.length <= 200;
}

/** 校验 session id（用于文件名与 CLI/`/resume` 参数）；非法时抛中文 SessionError。 */
export function assertValidSessionId(options: { dataDir: string; cwd: string; sessionId: string }): void {
  if (isValidSessionId(options.sessionId)) return;
  const dir = join(options.dataDir, "sessions", projectSlug(options.cwd));
  throw new SessionError(
    dir,
    `非法的会话 id：${JSON.stringify(options.sessionId)}（只能包含字母、数字、点、下划线与连字符，且以字母或数字开头）。`,
  );
}

/** 生成新的 session id（稳定唯一、可做文件名）：`s-<UTC 时间戳>-<6 位随机 hex>`。 */
export function generateSessionId(now: Date = new Date()): string {
  const stamp = now.toISOString().replace(/[-:]/g, "").replace(/\.\d+Z$/, "Z");
  const random = randomUUID().replace(/-/g, "").slice(0, 6);
  return `s-${stamp}-${random}`;
}

export interface SessionStoreOptions {
  /** $SONAR_HOME/data */
  dataDir: string;
  /** 工作目录（生成项目目录名） */
  cwd: string;
  /** 传入已有会话 id 即续写该文件（读入既有树、当前节点为最后一条记录）；缺省新建。 */
  sessionId?: string;
  now?: () => Date;
  generateId?: () => string;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isSessionRecord(value: unknown): value is SessionRecord {
  if (!isRecord(value)) return false;
  if (value["type"] !== "message") return false;
  if (typeof value["id"] !== "string" || value["id"].length === 0) return false;
  const parentId = value["parentId"];
  if (parentId !== null && (typeof parentId !== "string" || parentId.length === 0)) return false;
  if (typeof value["role"] !== "string") return false;
  return typeof value["content"] === "string" && typeof value["timestamp"] === "string";
}

function isSessionRole(value: unknown): value is SessionRole {
  return typeof value === "string" && (SESSION_ROLES as readonly string[]).includes(value);
}

/**
 * 校验记录的可选字段类型（role/ok/aborted/toolCalls 等）。
 * 旧版文件没有 ok/aborted 字段也合法（兼容 ticket 02/07 的会话文件）。
 */
function validateOptionalFields(record: SessionRecord, filePath: string, lineNumber: number): void {
  const at = `${filePath}（第 ${lineNumber} 行）`;
  if (record.ok !== undefined && typeof record.ok !== "boolean") {
    throw new SessionError(filePath, `会话文件记录字段 ok 必须为布尔值：${at}`);
  }
  if (record.aborted !== undefined && typeof record.aborted !== "boolean") {
    throw new SessionError(filePath, `会话文件记录字段 aborted 必须为布尔值：${at}`);
  }
  for (const field of ["toolCallId", "name", "finishReason", "label", "keepFrom"] as const) {
    const value = record[field];
    if (value !== undefined && typeof value !== "string") {
      throw new SessionError(filePath, `会话文件记录字段 ${field} 必须为字符串：${at}`);
    }
  }
  if (
    record.kind !== undefined &&
    record.kind !== "agents" &&
    record.kind !== "persona" &&
    record.kind !== "skills" &&
    record.kind !== "compaction"
  ) {
    throw new SessionError(
      filePath,
      `会话文件记录字段 kind 无效（必须为 agents / persona / skills / compaction）：${at}`,
    );
  }
  if (record.toolCalls !== undefined) {
    if (!Array.isArray(record.toolCalls)) {
      throw new SessionError(filePath, `会话文件记录字段 toolCalls 必须为数组：${at}`);
    }
    for (const call of record.toolCalls) {
      if (
        !isRecord(call) ||
        typeof call["id"] !== "string" ||
        typeof call["name"] !== "string" ||
        typeof call["arguments"] !== "string"
      ) {
        throw new SessionError(filePath, `会话文件记录的 toolCalls 条目缺少必要字段（id/name/arguments）：${at}`);
      }
    }
  }
}

/** 校验整棵会话树：重复 id / 孤立 parentId / 环 / 多根节点（中文 SessionError）。 */
function validateSessionTree(records: readonly SessionRecord[], filePath: string): void {
  if (records.length === 0) return;
  const byId = new Map<string, SessionRecord>();
  for (const record of records) {
    if (byId.has(record.id)) {
      throw new SessionError(filePath, `会话文件存在重复的消息 id：${record.id}（${filePath}）`);
    }
    byId.set(record.id, record);
  }
  const roots: SessionRecord[] = [];
  for (const record of records) {
    if (record.parentId === null) {
      roots.push(record);
      continue;
    }
    if (record.parentId === record.id) {
      throw new SessionError(filePath, `会话文件的 parentId 链形成环：节点 ${record.id} 指向自身（${filePath}）`);
    }
    if (!byId.has(record.parentId)) {
      throw new SessionError(
        filePath,
        `会话文件存在孤立记录：节点 ${record.id} 的 parentId=${record.parentId} 不存在（${filePath}）`,
      );
    }
  }
  if (roots.length === 0) {
    throw new SessionError(filePath, `会话文件的 parentId 链形成环（找不到根节点）：${filePath}`);
  }
  if (roots.length > 1) {
    throw new SessionError(filePath, `会话文件存在多个根节点（parentId 为 null 的记录只能有一条）：${filePath}`);
  }
  // 压缩摘要记录的保留边界必须指向本会话里真实存在的节点（append-only：不删除任何旧节点）。
  for (const record of records) {
    if (record.keepFrom !== undefined && !byId.has(record.keepFrom)) {
      throw new SessionError(
        filePath,
        `会话文件存在无效的压缩保留边界：节点 ${record.id} 的 keepFrom=${record.keepFrom} 不存在（${filePath}）`,
      );
    }
  }
  // 从每条记录沿 parentId 回溯，超过记录数仍回溯不完即环（防 A→B→A 无根/挂根混合场景）。
  for (const record of records) {
    let cursor: SessionRecord | undefined = record;
    let steps = 0;
    while (cursor !== undefined && cursor.parentId !== null) {
      if (steps > records.length) {
        throw new SessionError(filePath, `会话文件的 parentId 链形成环：节点 ${record.id} 回溯超过 ${records.length} 步（${filePath}）`);
      }
      cursor = byId.get(cursor.parentId);
      steps += 1;
    }
  }
}

function readExistingRecords(filePath: string): SessionRecord[] {
  if (!existsSync(filePath)) return [];
  let text: string;
  try {
    text = readFileSync(filePath, "utf8");
  } catch (error) {
    throw new SessionError(filePath, `无法读取会话文件：${filePath}\n${errorMessage(error)}`);
  }
  const records: SessionRecord[] = [];
  const lines = text.split(/\r?\n/);
  for (let index = 0; index < lines.length; index += 1) {
    const line = (lines[index] ?? "").trim();
    if (line.length === 0) continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch (error) {
      throw new SessionError(filePath, `会话文件内容无法解析：${filePath}（第 ${index + 1} 行）\n${errorMessage(error)}`);
    }
    if (!isSessionRecord(parsed)) {
      throw new SessionError(filePath, `会话文件记录缺少必要字段（type/id/parentId/role/content/timestamp）：${filePath}（第 ${index + 1} 行）`);
    }
    if (!isSessionRole(parsed.role)) {
      throw new SessionError(
        filePath,
        `会话文件记录的角色无效：${filePath}（第 ${index + 1} 行）\nrole 必须为 ${SESSION_ROLES.join(" / ")} 之一，实际为 ${JSON.stringify(parsed.role)}。`,
      );
    }
    validateOptionalFields(parsed, filePath, index + 1);
    records.push(parsed);
  }
  validateSessionTree(records, filePath);
  return records;
}

/** 当前分支节点（叶子）的摘要信息；空会话为 null。 */
export interface SessionMeta {
  readonly title?: string;
  readonly updatedAt?: string;
}

/** 读取会话元数据（标题）；文件缺失/损坏返回 undefined（元数据绝不破坏消息解析）。 */
export function readSessionMeta(options: { dataDir: string; cwd: string; sessionId: string }): SessionMeta | undefined {
  const path = sessionMetaFilePath(options);
  if (!existsSync(path)) return undefined;
  try {
    const parsed: unknown = JSON.parse(readFileSync(path, "utf8"));
    if (!isRecord(parsed)) return undefined;
    const title = typeof parsed["title"] === "string" && parsed["title"].trim().length > 0 ? parsed["title"] : undefined;
    const updatedAt = typeof parsed["updatedAt"] === "string" ? parsed["updatedAt"] : undefined;
    if (title === undefined && updatedAt === undefined) return undefined;
    return {
      ...(title !== undefined ? { title } : {}),
      ...(updatedAt !== undefined ? { updatedAt } : {}),
    };
  } catch {
    return undefined;
  }
}

/** 原子写入会话元数据（仅写独立 .meta.json，不改消息 JSONL 的任何历史行）。 */
function writeSessionMeta(options: { dataDir: string; cwd: string; sessionId: string }, meta: SessionMeta): void {
  const path = sessionMetaFilePath(options);
  const temp = `${path}.${process.pid}.${randomUUID().slice(0, 8)}.tmp`;
  try {
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(temp, `${JSON.stringify(meta)}\n`, "utf8");
    renameSync(temp, path);
  } catch (error) {
    throw new SessionError(path, `无法写入会话元数据：${path}\n${errorMessage(error)}`);
  }
}

/**
 * 会话写入器：append-only，逐条追加 JSONL 行，同时维护内存中的消息树。
 *
 * - 默认 parentId = 当前分支节点（`lastId()`）；可用 `append(input)` 里的 `parentId`
 *   显式指定父节点（`/fork`），或用 `setCurrentNode(id)` 选择任意节点后继续；
 * - 构造时若会话文件已存在则读入并验证整棵树，当前节点默认是文件最后一条记录；
 * - 旧线性链文件（无 ok 字段等）仍可读入；只 append，不改写旧行。
 */
export class SessionStore {
  readonly id: string;
  readonly file: string;
  readonly dataDir: string;
  readonly cwd: string;
  private readonly records: SessionRecord[];
  private readonly recordMap: Map<string, SessionRecord>;
  private readonly childMap: Map<string | null, SessionRecord[]>;
  private readonly now: () => Date;
  private readonly generateId: () => string;
  /** 当前分支节点（choice / 当前叶子）：默认最后一个追加的记录，可由 setCurrentNode / append 更新。 */
  private currentLeaf: string | null;

  constructor(options: SessionStoreOptions) {
    assertValidSessionId({ dataDir: options.dataDir, cwd: options.cwd, sessionId: options.sessionId ?? "s" });
    const now = options.now ?? (() => new Date());
    this.id = options.sessionId ?? generateSessionId(now());
    if (!isValidSessionId(this.id)) {
      assertValidSessionId({ dataDir: options.dataDir, cwd: options.cwd, sessionId: this.id });
    }
    this.dataDir = options.dataDir;
    this.cwd = options.cwd;
    this.file = sessionFilePath({ dataDir: options.dataDir, cwd: options.cwd, sessionId: this.id });
    this.now = now;
    this.generateId = options.generateId ?? (() => `msg_${randomUUID().replace(/-/g, "").slice(0, 16)}`);
    this.records = readExistingRecords(this.file);
    this.recordMap = new Map();
    this.childMap = new Map();
    for (const record of this.records) {
      this.recordMap.set(record.id, record);
      const siblings = this.childMap.get(record.parentId) ?? [];
      siblings.push(record);
      this.childMap.set(record.parentId, siblings);
    }
    this.currentLeaf = this.records[this.records.length - 1]?.id ?? null;
  }

  /**
   * 追加一条消息（只 append，旧行逐字节不动）：
   * - id 新生成；parentId 缺省接在当前分支节点（`currentLeaf`）之后（空会话为 null）；
   * - 显式 `input.parentId` 可用于在当前树任意节点下开新分支；
   * - 追加成功后当前节点移到新记录。
   */
  append(input: SessionMessageInput): SessionRecord {
    if (input.ok !== undefined && typeof input.ok !== "boolean") {
      throw new SessionError(this.file, `无法追加消息：字段 ok 必须为布尔值（${this.file}）`);
    }
    if (input.aborted !== undefined && typeof input.aborted !== "boolean") {
      throw new SessionError(this.file, `无法追加消息：字段 aborted 必须为布尔值（${this.file}）`);
    }
    if (
      input.kind !== undefined &&
      input.kind !== "agents" &&
      input.kind !== "persona" &&
      input.kind !== "skills" &&
      input.kind !== "compaction"
    ) {
      throw new SessionError(
        this.file,
        `无法追加消息：字段 kind 必须为 agents / persona / skills / compaction（${this.file}）`,
      );
    }
    if (input.keepFrom !== undefined) {
      if (typeof input.keepFrom !== "string" || input.keepFrom.length === 0) {
        throw new SessionError(this.file, `无法追加消息：字段 keepFrom 必须为非空节点 id（${this.file}）`);
      }
      if (!this.recordMap.has(input.keepFrom)) {
        throw new SessionError(this.file, `无法追加消息：keepFrom 指向不存在的节点 ${input.keepFrom}（${this.file}）`);
      }
    }
    const parentId = input.parentId !== undefined ? input.parentId : this.currentLeaf;
    if (parentId === null) {
      if (this.records.length > 0) {
        throw new SessionError(this.file, `无法追加消息：会话已存在根节点，parentId 不能为 null（${this.file}）`);
      }
    } else if (!this.recordMap.has(parentId)) {
      throw new SessionError(this.file, `无法追加消息：parentId 指向不存在的节点 ${parentId}（${this.file}）`);
    }
    const id = this.generateId();
    if (this.recordMap.has(id)) {
      throw new SessionError(this.file, `无法追加消息：生成的记录 id 与已有节点重复 ${id}（${this.file}）`);
    }
    const record: SessionRecord = {
      type: "message",
      id,
      parentId: parentId ?? null,
      role: input.role,
      content: input.content,
      timestamp: this.now().toISOString(),
    };
    if (input.toolCalls !== undefined && input.toolCalls.length > 0) {
      record.toolCalls = input.toolCalls.map((call) => ({ id: call.id, name: call.name, arguments: call.arguments }));
    }
    if (input.toolCallId !== undefined) record.toolCallId = input.toolCallId;
    if (input.name !== undefined) record.name = input.name;
    if (input.ok !== undefined) record.ok = input.ok;
    if (input.aborted !== undefined) record.aborted = input.aborted;
    if (input.usage !== undefined) record.usage = input.usage;
    if (input.finishReason !== undefined) record.finishReason = input.finishReason;
    if (input.kind !== undefined) record.kind = input.kind;
    if (input.label !== undefined) record.label = input.label;
    if (input.keepFrom !== undefined) record.keepFrom = input.keepFrom;

    try {
      mkdirSync(dirname(this.file), { recursive: true });
      appendFileSync(this.file, `${JSON.stringify(record)}\n`, "utf8");
    } catch (error) {
      throw new SessionError(this.file, `无法写入会话文件：${this.file}\n${errorMessage(error)}`);
    }
    this.records.push(record);
    this.recordMap.set(record.id, record);
    const siblings = this.childMap.get(record.parentId) ?? [];
    siblings.push(record);
    this.childMap.set(record.parentId, siblings);
    this.currentLeaf = record.id;
    return record;
  }

  /** 读取到的全部记录（已有 + 本次追加；按文件顺序，含所有分支）。 */
  list(): readonly SessionRecord[] {
    return this.records;
  }

  /** 当前分支节点 id（空会话为 null）；也是下一次缺省 append 的 parentId。 */
  lastId(): string | null {
    return this.currentLeaf;
  }

  /** 当前分支节点 id（`lastId()` 的别名，语义更清晰）。 */
  currentLeafId(): string | null {
    return this.currentLeaf;
  }

  /** 按 id 查节点（不存在返回 undefined）。 */
  byId(id: string): SessionRecord | undefined {
    return this.recordMap.get(id);
  }

  /** 某个节点的直接子节点（按追加顺序）；`id === null` 返回根节点。 */
  childrenOf(id: string | null): readonly SessionRecord[] {
    return this.childMap.get(id) ?? [];
  }

  /** 根节点（正常只有 1 个）。 */
  roots(): readonly SessionRecord[] {
    return this.childrenOf(null);
  }

  /** 所有叶子节点（没有子节点的记录，按文件顺序）。 */
  leaves(): readonly SessionRecord[] {
    return this.records.filter((record) => this.childrenOf(record.id).length === 0);
  }

  /** 从根到 nodeId 的完整回溯路径（含两端）；未找到节点抛中文 SessionError。 */
  pathTo(nodeId: string): SessionRecord[] {
    if (!this.recordMap.has(nodeId)) {
      throw new SessionError(this.file, `未找到节点：${nodeId}（${this.file}）`);
    }
    const path: SessionRecord[] = [];
    let cursor = this.recordMap.get(nodeId);
    const guard = this.records.length + 1;
    while (cursor !== undefined) {
      path.push(cursor);
      if (path.length > guard) {
        throw new SessionError(this.file, `会话文件的 parentId 链形成环：节点 ${nodeId}（${this.file}）`);
      }
      cursor = cursor.parentId === null ? undefined : this.recordMap.get(cursor.parentId);
    }
    path.reverse();
    return path;
  }

  /** 当前分支 root → 当前节点 的记录列表（runTurn 上下文来源）。 */
  currentBranch(): SessionRecord[] {
    return this.currentLeaf === null ? [] : this.pathTo(this.currentLeaf);
  }

  /** 选择任意节点作为当前分支节点（`/tree <id>` 跳转后继续聊）；未找到抛中文 SessionError。 */
  setCurrentNode(nodeId: string): void {
    if (!this.recordMap.has(nodeId)) {
      throw new SessionError(this.file, `未找到节点：${nodeId}（${this.file}）`);
    }
    this.currentLeaf = nodeId;
  }

  /** 节点 id 解析：精确 id 或唯一前缀；空/不唯一/不存在都抛中文 SessionError。 */
  resolveNodeId(raw: string): string {
    const value = raw.trim();
    if (value.length === 0) {
      throw new SessionError(this.file, "节点 id 不能为空。");
    }
    if (this.recordMap.has(value)) return value;
    const matches = this.records.filter((record) => record.id.startsWith(value));
    if (matches.length === 1) return matches[0]!.id;
    if (matches.length > 1) {
      throw new SessionError(this.file, `节点 id 不唯一：${value}（匹配 ${matches.length} 个节点，请提供更完整的 id）。`);
    }
    throw new SessionError(this.file, `未找到节点：${value}（${this.file}）`);
  }

  /** 当前会话标题（元数据 sidecar；没有则 undefined）。 */
  title(): string | undefined {
    return readSessionMeta({ dataDir: this.dataDir, cwd: this.cwd, sessionId: this.id })?.title;
  }

  /** 重命名当前会话（只写独立 .meta.json，绝不改写消息 JSONL 历史行）。 */
  setTitle(title: string): void {
    const trimmed = title.trim();
    if (trimmed.length === 0) {
      throw new SessionError(this.file, "会话标题不能为空。");
    }
    const existing = readSessionMeta({ dataDir: this.dataDir, cwd: this.cwd, sessionId: this.id });
    writeSessionMeta(
      { dataDir: this.dataDir, cwd: this.cwd, sessionId: this.id },
      { ...(existing ?? {}), title: trimmed, updatedAt: this.now().toISOString() },
    );
  }
}

/** 会话列表条目（`/resume` 列表与 `--resume` 无参恢复最近会话共用）。 */
export interface SessionSummary {
  readonly id: string;
  readonly file: string;
  readonly title?: string;
  /** 文件中的消息记录条数（全部分支）。 */
  readonly messageCount: number;
  /** 分支叶子数。 */
  readonly branchCount: number;
  /** 当前/最后节点 id（文件最后一条记录）。 */
  readonly currentLeafId: string | null;
  readonly updatedAt: string;
  readonly updatedAtMs: number;
  /** 文件损坏时的中文错误（列表仍展示，不崩溃）。 */
  readonly error?: string;
}

/**
 * 列举当前项目目录下的全部会话（按最近更新倒序；坏文件以 error 字段呈现，不抛错）。
 * 只扫 `.jsonl` 消息文件；`.meta.json` 元数据不是会话文件。
 */
export function listSessions(options: { dataDir: string; cwd: string }): SessionSummary[] {
  const dir = join(options.dataDir, "sessions", projectSlug(options.cwd));
  let names: string[];
  try {
    names = readdirSync(dir).filter((name) => name.endsWith(".jsonl") && !name.endsWith(".meta.json"));
  } catch {
    return [];
  }
  const summaries: SessionSummary[] = [];
  for (const name of names) {
    if (!name.endsWith(".jsonl")) continue;
    const id = name.slice(0, -".jsonl".length);
    if (!isValidSessionId(id)) continue;
    const file = join(dir, name);
    let updatedAtMs = 0;
    try {
      updatedAtMs = statSync(file).mtimeMs;
    } catch {
      // 文件在读取期间消失：跳过。
      continue;
    }
    const title = readSessionMeta({ dataDir: options.dataDir, cwd: options.cwd, sessionId: id })?.title;
    try {
      const records = readExistingRecords(file);
      summaries.push({
        id,
        file,
        ...(title !== undefined ? { title } : {}),
        messageCount: records.length,
        branchCount: records.filter((record) => records.every((other) => other.parentId !== record.id)).length,
        currentLeafId: records[records.length - 1]?.id ?? null,
        updatedAt: new Date(updatedAtMs).toISOString(),
        updatedAtMs,
      });
    } catch (error) {
      summaries.push({
        id,
        file,
        ...(title !== undefined ? { title } : {}),
        messageCount: 0,
        branchCount: 0,
        currentLeafId: null,
        updatedAt: new Date(updatedAtMs).toISOString(),
        updatedAtMs,
        error: errorMessage(error),
      });
    }
  }
  summaries.sort((a, b) => {
    if (b.updatedAtMs !== a.updatedAtMs) return b.updatedAtMs - a.updatedAtMs;
    if (a.id !== b.id) return b.id.localeCompare(a.id);
    return 0;
  });
  return summaries;
}

/** 最近更新的会话；没有会话返回 undefined。 */
export function latestSessionSummary(options: { dataDir: string; cwd: string }): SessionSummary | undefined {
  return listSessions(options)[0];
}

/**
 * 打开既有会话（`--resume` / `/resume`）：id 必须合法且文件存在；
 * 读入既有树并验证（坏文件抛中文 SessionError），当前节点 = 文件最后一条记录。
 */
export function loadSession(options: { dataDir: string; cwd: string; sessionId: string }): SessionStore {
  assertValidSessionId(options);
  const file = sessionFilePath(options);
  if (!existsSync(file)) {
    throw new SessionError(file, `未找到会话：${options.sessionId}（${file}）`);
  }
  return new SessionStore({ dataDir: options.dataDir, cwd: options.cwd, sessionId: options.sessionId });
}
