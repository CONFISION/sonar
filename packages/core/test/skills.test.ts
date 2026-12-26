/**
 * ticket 11：Skill 发现 / 优先级 / frontmatter 容错 / 目录注入 / 按需加载全文。
 *
 * 覆盖（spec 故事 43、DoD ④）：
 * - 发现项目 `.sonar/skills/<name>/SKILL.md` 与全局 `$SONAR_HOME/skills/<name>/SKILL.md`；同名项目覆盖全局；
 * - 开放 Agent Skills frontmatter 的 YAML 子集（引号/转义/冒号/块标量/续行/注释/未知字段）与坏文件诊断；
 * - 普通请求只含名称 + 一句话描述（不含全文、不进 system）；模型调用 `skill` 工具后下一请求含全文；
 * - 目录只注入一次，目录变化追加新块；无技能不注入不报错；路径安全（name 不能穿越）。
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ChatProvider, ChatRequest, ProviderEvent } from "@sonar/ai";
import {
  createBuiltinTools,
  createSkillTool,
  discoverSkills,
  formatSkillCatalog,
  isValidSkillName,
  loadSkill,
  oneLineDescription,
  parseSkillFrontmatter,
  runTurn,
  SKILL_CATALOG_LABEL,
  SKILL_TOOL_NAME,
  SessionStore,
  type AgentEvent,
  type SessionRecord,
} from "@sonar/core";

let tempRoot: string;
let projectDir: string;
let sonarHome: string;

beforeEach(() => {
  tempRoot = mkdtempSync(join(tmpdir(), "sonar-skills-test-"));
  projectDir = join(tempRoot, "project");
  sonarHome = join(tempRoot, "sonar-home");
  mkdirSync(projectDir, { recursive: true });
  mkdirSync(sonarHome, { recursive: true });
});

afterEach(() => {
  rmSync(tempRoot, { recursive: true, force: true });
});

function writeProjectSkill(name: string, content: string): string {
  const dir = join(projectDir, ".sonar", "skills", name);
  mkdirSync(dir, { recursive: true });
  const path = join(dir, "SKILL.md");
  writeFileSync(path, content, "utf8");
  return path;
}

function writeGlobalSkill(name: string, content: string): string {
  const dir = join(sonarHome, "skills", name);
  mkdirSync(dir, { recursive: true });
  const path = join(dir, "SKILL.md");
  writeFileSync(path, content, "utf8");
  return path;
}

function skillFile(name: string, description: string, body: string): string {
  return `---\nname: ${name}\ndescription: ${description}\n---\n\n${body}\n`;
}

function makeSession(sessionId = "s-skills-test"): SessionStore {
  let counter = 0;
  return new SessionStore({
    dataDir: join(tempRoot, "data"),
    cwd: projectDir,
    sessionId,
    now: () => new Date("2026-12-26T10:00:00.000Z"),
    generateId: () => `m-${(counter += 1)}`,
  });
}

function readSession(file: string): SessionRecord[] {
  return readFileSync(file, "utf8")
    .split("\n")
    .filter((line) => line.trim().length > 0)
    .map((line) => JSON.parse(line) as SessionRecord);
}

// ---------------------------------------------------------------------------
// frontmatter 解析（YAML 子集）
// ---------------------------------------------------------------------------

describe("frontmatter：开放 Agent Skills 格式的 YAML 子集", () => {
  test("普通标量：name / description、冒号值、正文分离", () => {
    const result = parseSkillFrontmatter(
      "---\nname: pdf\ndescription: 处理 PDF：提取文本与表格\n---\n\n# 正文标题\n\n步骤…\n",
    );
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.frontmatter.name).toBe("pdf");
    expect(result.frontmatter.description).toBe("处理 PDF：提取文本与表格");
    expect(result.frontmatter.fields).toEqual({
      name: "pdf",
      description: "处理 PDF：提取文本与表格",
    });
    expect(result.body).toContain("# 正文标题");
    expect(result.body).toContain("步骤…");
  });

  test("双引号：转义（\\n / \\\" / \\\\ / \\u）与尾随注释", () => {
    const result = parseSkillFrontmatter(
      '---\nname: "pdf"\ndescription: "第一行\\n第二行 \\"引号\\" \\\\ 反斜杠 \\u4e2d" # 行尾注释\n---\nbody\n',
    );
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.frontmatter.name).toBe("pdf");
    expect(result.frontmatter.description).toBe('第一行\n第二行 "引号" \\ 反斜杠 中');
  });

  test("单引号：'' 转义为单引号，冒号/井号保留", () => {
    const result = parseSkillFrontmatter(
      "---\nname: 'it''s'\ndescription: 'a: b # not comment'\n---\nbody\n",
    );
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.frontmatter.name).toBe("it's");
    expect(result.frontmatter.description).toBe("a: b # not comment");
  });

  test("块标量：| 字面、|- 去尾换行、> 折叠、>- 折叠去尾换行", () => {
    const literal = parseSkillFrontmatter("---\ndescription: |\n  第一行\n  第二行\n---\nbody\n");
    expect(literal.ok).toBe(true);
    if (literal.ok) expect(literal.frontmatter.description).toBe("第一行\n第二行\n");

    const stripped = parseSkillFrontmatter("---\ndescription: |-\n  第一行\n  第二行\n---\nbody\n");
    expect(stripped.ok).toBe(true);
    if (stripped.ok) expect(stripped.frontmatter.description).toBe("第一行\n第二行");

    const folded = parseSkillFrontmatter(
      "---\ndescription: >\n  第一行\n  第二行\n\n  第三段\n---\nbody\n",
    );
    expect(folded.ok).toBe(true);
    if (folded.ok) expect(folded.frontmatter.description).toBe("第一行 第二行\n第三段\n");

    const foldedStripped = parseSkillFrontmatter("---\ndescription: >-\n  甲\n  乙\n---\nbody\n");
    expect(foldedStripped.ok).toBe(true);
    if (foldedStripped.ok) expect(foldedStripped.frontmatter.description).toBe("甲 乙");
  });

  test("缩进续行折叠为一行；整行注释与未知字段（含嵌套块）跳过", () => {
    const result = parseSkillFrontmatter(
      [
        "---",
        "# 头部注释",
        "name: pdf",
        "description: 第一行",
        "  第二行",
        "metadata:",
        "  author: someone",
        "  tags:",
        "    - a",
        "version: 1.0",
        "---",
        "body",
      ].join("\n"),
    );
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.frontmatter.name).toBe("pdf");
    expect(result.frontmatter.description).toBe("第一行 第二行");
    expect(result.frontmatter.fields["version"]).toBe("1.0");
  });

  test("BOM + CRLF 与缺省字段（缺 name 不报错、缺 description 不设置）", () => {
    const bomCrlf = parseSkillFrontmatter("\uFEFF---\r\nname: pdf\r\ndescription: \"甲\\n乙\"\r\n---\r\nbody\r\n");
    expect(bomCrlf.ok).toBe(true);
    if (bomCrlf.ok) {
      expect(bomCrlf.frontmatter.name).toBe("pdf");
      expect(bomCrlf.frontmatter.description).toBe("甲\n乙");
    }

    const noName = parseSkillFrontmatter("---\ndescription: 只有描述\n---\n");
    expect(noName.ok).toBe(true);
    if (noName.ok) {
      expect(noName.frontmatter.name).toBeUndefined();
      expect(noName.frontmatter.description).toBe("只有描述");
    }

    const noDesc = parseSkillFrontmatter("---\nname: only\n---\n");
    expect(noDesc.ok).toBe(true);
    if (noDesc.ok) expect(noDesc.frontmatter.description).toBeUndefined();
  });

  test("坏 frontmatter 全部给中文诊断（缺头 / 未闭合 / 非法行 / 未闭合引号 / 缩进 / 坏标记）", () => {
    const cases: readonly { content: string; pattern: RegExp }[] = [
      { content: "没有头部\nname: x\n", pattern: /缺少 frontmatter/ },
      { content: "---\nname: x\ndescription: y\n", pattern: /未闭合/ },
      { content: "---\njust a line\n---\n", pattern: /key: value/ },
      { content: '---\ndescription: "未闭合\n---\n', pattern: /引号字符串未闭合/ },
      { content: "---\n  name: x\n---\n", pattern: /缩进非法/ },
      { content: "---\ndescription: |x\n---\n", pattern: /块标量标记非法/ },
    ];
    for (const { content, pattern } of cases) {
      const result = parseSkillFrontmatter(content);
      expect(result.ok).toBe(false);
      if (!result.ok) expect(result.error).toMatch(pattern);
    }
  });

  test("oneLineDescription 压成一句话", () => {
    expect(oneLineDescription("  第一行\n  第二行\t第三  ")).toBe("第一行 第二行 第三");
  });
});

// ---------------------------------------------------------------------------
// 发现 + 优先级 + 诊断
// ---------------------------------------------------------------------------

describe("discoverSkills：项目 + 全局、同名项目优先、容错诊断", () => {
  test("项目与全局自动发现：名称/来源/一句话描述/路径，按名称排序", () => {
    const projectPath = writeProjectSkill("pdf", skillFile("pdf", "整理 PDF 文档", "正文 A"));
    const globalPath = writeGlobalSkill(
      "review",
      "---\nname: review\ndescription: 代码审查\n  清单\n---\n\n正文 B\n",
    );

    const result = discoverSkills({ cwd: projectDir, sonarHome });
    expect(result.diagnostics).toEqual([]);
    expect(result.skills).toEqual([
      {
        name: "pdf",
        description: "整理 PDF 文档",
        scope: "project",
        path: projectPath,
        dir: join(projectDir, ".sonar", "skills", "pdf"),
      },
      {
        name: "review",
        description: "代码审查 清单",
        scope: "global",
        path: globalPath,
        dir: join(sonarHome, "skills", "review"),
      },
    ]);
    // 只暴露名称 + 一句话描述：SkillEntry 里没有全文。
    expect(Object.keys(result.skills[0]!).sort()).toEqual(["description", "dir", "name", "path", "scope"]);
  });

  test("同名冲突：项目覆盖全局（按目录名判定优先级）", () => {
    writeGlobalSkill("pdf", skillFile("pdf", "全局版本", "GLOBAL_BODY"));
    const projectPath = writeProjectSkill("pdf", skillFile("pdf", "项目版本", "PROJECT_BODY"));
    writeGlobalSkill("only-global", skillFile("only-global", "只在全局", "G"));

    const result = discoverSkills({ cwd: projectDir, sonarHome });
    const pdf = result.skills.find((item) => item.name === "pdf");
    expect(pdf?.scope).toBe("project");
    expect(pdf?.description).toBe("项目版本");
    expect(pdf?.path).toBe(projectPath);
    expect(result.skills.map((item) => item.name)).toEqual(["only-global", "pdf"]);
  });

  test("无 skills 目录：空结果、无诊断、不报错", () => {
    expect(discoverSkills({ cwd: projectDir, sonarHome })).toEqual({ skills: [], diagnostics: [] });
  });

  test("坏文件容错：缺 SKILL.md / 坏 frontmatter / 缺 description 都跳过并给中文诊断，好技能仍被发现", () => {
    // 缺 SKILL.md 的目录。
    mkdirSync(join(projectDir, ".sonar", "skills", "empty-dir"), { recursive: true });
    // 坏 frontmatter。
    writeProjectSkill("broken", "没有 frontmatter\n只有正文\n");
    // 缺 description。
    writeProjectSkill("no-desc", "---\nname: no-desc\n---\n正文\n");
    // 同一层的散文件与隐藏目录应被忽略（不产生诊断）。
    writeFileSync(join(projectDir, ".sonar", "skills", "README.md"), "说明", "utf8");
    mkdirSync(join(projectDir, ".sonar", "skills", ".hidden"), { recursive: true });
    // 好技能。
    writeProjectSkill("good", skillFile("good", "可用技能", "GOOD_BODY"));

    const result = discoverSkills({ cwd: projectDir, sonarHome });
    expect(result.skills.map((item) => item.name)).toEqual(["good"]);
    const messages = result.diagnostics.map((item) => item.message);
    expect(messages.some((text) => text.includes("缺少 SKILL.md") && text.includes("empty-dir"))).toBe(true);
    expect(messages.some((text) => text.includes("frontmatter 无效") && text.includes("broken"))).toBe(true);
    expect(messages.some((text) => text.includes("缺少 description") && text.includes("no-desc"))).toBe(true);
    expect(messages.some((text) => text.includes("README"))).toBe(false);
    expect(messages.some((text) => text.includes(".hidden"))).toBe(false);
  });

  test("SKILL.md 的 name 与目录名不一致：给诊断但仍按目录名注册", () => {
    writeProjectSkill("pdf", skillFile("other-name", "描述", "body"));
    const result = discoverSkills({ cwd: projectDir, sonarHome });
    expect(result.skills.map((item) => item.name)).toEqual(["pdf"]);
    expect(result.skills[0]?.description).toBe("描述");
    expect(result.diagnostics).toHaveLength(1);
    expect(result.diagnostics[0]?.message).toContain("不一致");
    expect(result.diagnostics[0]?.message).toContain("other-name");
  });

  test("非法目录名（含空格/前导点）被拒绝并诊断；路径安全检查", () => {
    writeProjectSkill("has space", skillFile("has space", "描述", "body"));
    writeProjectSkill("ok-name", skillFile("ok-name", "描述", "body"));
    const result = discoverSkills({ cwd: projectDir, sonarHome });
    expect(result.skills.map((item) => item.name)).toEqual(["ok-name"]);
    expect(result.diagnostics.some((item) => item.message.includes("目录名非法"))).toBe(true);

    expect(isValidSkillName("pdf")).toBe(true);
    expect(isValidSkillName("代码-审查_1.0")).toBe(true);
    for (const bad of ["../secret", "a/b", "..", ".hidden", "", "a b"]) {
      expect(isValidSkillName(bad)).toBe(false);
    }
  });
});

describe("loadSkill / formatSkillCatalog / createSkillTool", () => {
  test("loadSkill 按名称读全文；非法名（路径穿越）与未知名中文错误", () => {
    const path = writeProjectSkill("pdf", skillFile("pdf", "整理 PDF", "PDF_BODY_UNIQUE_MARKER"));
    const loaded = loadSkill({ cwd: projectDir, sonarHome, name: "pdf" });
    expect(loaded.ok).toBe(true);
    if (!loaded.ok) return;
    expect(loaded.skill.path).toBe(path);
    expect(loaded.content).toBe(readFileSync(path, "utf8"));
    expect(loaded.content).toContain("PDF_BODY_UNIQUE_MARKER");

    const traversal = loadSkill({ cwd: projectDir, sonarHome, name: "../../etc/passwd" });
    expect(traversal.ok).toBe(false);
    if (!traversal.ok) expect(traversal.error).toContain("非法的技能名");

    const missing = loadSkill({ cwd: projectDir, sonarHome, name: "no-such" });
    expect(missing.ok).toBe(false);
    if (!missing.ok) expect(missing.error).toContain("未找到技能");

    // 同名项目覆盖全局时 loadSkill 读项目版本。
    writeGlobalSkill("pdf", skillFile("pdf", "全局", "GLOBAL_BODY"));
    const again = loadSkill({ cwd: projectDir, sonarHome, name: "pdf" });
    expect(again.ok).toBe(true);
    if (again.ok) expect(again.content).toContain("PDF_BODY_UNIQUE_MARKER");
  });

  test("目录注入块：只有名称 + 一句话描述（无全文/无正文）；空列表不产出", () => {
    writeProjectSkill("pdf", skillFile("pdf", "整理 PDF 文档", "BODY_SECRET_MARKER"));
    writeGlobalSkill("review", skillFile("review", "代码审查清单", "REVIEW_SECRET_MARKER"));
    const { skills } = discoverSkills({ cwd: projectDir, sonarHome });
    const catalog = formatSkillCatalog(skills);
    expect(catalog).toBeDefined();
    expect(catalog).toContain("pdf");
    expect(catalog).toContain("整理 PDF 文档");
    expect(catalog).toContain("review");
    expect(catalog).toContain("代码审查清单");
    expect(catalog).not.toContain("BODY_SECRET_MARKER");
    expect(catalog).not.toContain("REVIEW_SECRET_MARKER");
    expect(catalog).not.toContain("---");
    expect(formatSkillCatalog([])).toBeUndefined();
  });

  test("skill 工具：按名称返回 SKILL.md 全文；非法/未知名称返回 ok=false 结果", () => {
    writeProjectSkill("pdf", skillFile("pdf", "整理 PDF", "PDF_BODY_UNIQUE_MARKER"));
    const tool = createSkillTool({ cwd: projectDir, sonarHome });
    expect(tool.name).toBe(SKILL_TOOL_NAME);
    expect(tool.parameters["required"]).toEqual(["name"]);

    const ok = tool.execute({ name: "pdf" }, { cwd: projectDir });
    if (ok instanceof Promise) throw new Error("createSkillTool.execute 应为同步实现");
    expect(ok.ok).toBe(true);
    expect(ok.content).toContain("PDF_BODY_UNIQUE_MARKER");
    expect(ok.content).toContain("name: pdf");

    const bad = tool.execute({ name: "../../etc/passwd" }, { cwd: projectDir });
    if (bad instanceof Promise) throw new Error("unexpected");
    expect(bad.ok).toBe(false);
    expect(bad.content).toContain("非法的技能名");

    const empty = tool.execute({ name: "  " }, { cwd: projectDir });
    if (empty instanceof Promise) throw new Error("unexpected");
    expect(empty.ok).toBe(false);
    expect(empty.content).toContain("参数 name");

    const unknown = tool.execute({ name: "ghost" }, { cwd: projectDir });
    if (unknown instanceof Promise) throw new Error("unexpected");
    expect(unknown.ok).toBe(false);
    expect(unknown.content).toContain("未找到技能");
  });
});

// ---------------------------------------------------------------------------
// runTurn 集成：目录注入（名称+描述）→ 按需加载全文 → 后续回合不重复注入
// ---------------------------------------------------------------------------

type ScriptStep = readonly ProviderEvent[];

class ScriptedProvider implements ChatProvider {
  readonly model = "scripted-model";
  readonly requests: ChatRequest[] = [];
  private cursor = 0;

  constructor(private readonly script: readonly ScriptStep[]) {}

  async *streamChat(request: ChatRequest): AsyncGenerator<ProviderEvent, void, void> {
    this.requests.push({
      messages: [...request.messages],
      ...(request.tools !== undefined ? { tools: [...request.tools] } : {}),
    });
    const step = this.script[this.cursor];
    this.cursor += 1;
    if (step === undefined) throw new Error("脚本已用尽：模型被请求了多余的一步");
    for (const event of step) yield event;
  }
}

function reply(text: string): ScriptStep {
  return [
    { type: "text_delta", delta: text },
    { type: "finish", reason: "stop" },
  ];
}

function skillCall(id: string, args: string): ScriptStep {
  return [
    { type: "tool_call_delta", index: 0, id, name: SKILL_TOOL_NAME },
    { type: "tool_call_delta", index: 0, argumentsDelta: args },
    { type: "finish", reason: "tool_calls" },
  ];
}

async function collect(stream: AsyncIterable<AgentEvent>): Promise<AgentEvent[]> {
  const events: AgentEvent[] = [];
  for await (const event of stream) events.push(event);
  return events;
}

function requestText(request: ChatRequest): string {
  return request.messages.map((message) => message.content).join("\n<<MSG>>\n");
}

const PDF_BODY_MARKER = "PDF_BODY_UNIQUE_MARKER_7f3a";
const REVIEW_BODY_MARKER = "REVIEW_BODY_UNIQUE_MARKER_9c1d";

describe("runTurn：平时只露名称+描述，用到才加载全文", () => {
  test("首请求只含名称+描述（无全文、system 仍是 SYSTEM.md 原文），调用 skill 后下一请求含全文", async () => {
    const pdfPath = writeProjectSkill(
      "pdf",
      skillFile("pdf", "整理 PDF 文档", `# PDF 正文\n\n${PDF_BODY_MARKER}\n\n步骤 1…`),
    );
    writeGlobalSkill("review", skillFile("review", "代码审查清单", `REVIEW 正文 ${REVIEW_BODY_MARKER}`));

    const provider = new ScriptedProvider([
      skillCall("call_skill_pdf", '{"name":"pdf"}'),
      reply("已按技能处理。"),
    ]);
    const session = makeSession();
    const events = await collect(
      runTurn(
        {
          provider,
          cwd: projectDir,
          tools: createBuiltinTools(),
          session,
          sonarHome,
          system: "SYSTEM_ONLY_原文\n",
        },
        "请处理文件",
      ),
    );

    // 1) 注入事件：kind=skills、label=技能目录，内容只有名称 + 描述。
    const injected = events.filter((event) => event.type === "injected");
    expect(injected).toHaveLength(1);
    const first = injected[0]!;
    if (first.type !== "injected") throw new Error("unexpected");
    expect(first.kind).toBe("skills");
    expect(first.label).toBe(SKILL_CATALOG_LABEL);
    expect(first.content).toContain("pdf");
    expect(first.content).toContain("整理 PDF 文档");
    expect(first.content).toContain("review");
    expect(first.content).toContain("代码审查清单");
    expect(first.content).not.toContain(PDF_BODY_MARKER);
    expect(first.content).not.toContain(REVIEW_BODY_MARKER);

    // 2) 首请求：system 逐字节只有 SYSTEM.md 原文；消息只含目录（名称+描述），不含任何全文。
    expect(provider.requests).toHaveLength(2);
    const firstRequest = provider.requests[0]!;
    const systemMessages = firstRequest.messages.filter((message) => message.role === "system");
    expect(systemMessages).toEqual([{ role: "system", content: "SYSTEM_ONLY_原文\n" }]);
    const firstText = requestText(firstRequest);
    expect(firstText).toContain("pdf");
    expect(firstText).toContain("整理 PDF 文档");
    expect(firstText).toContain("review");
    expect(firstText).toContain("代码审查清单");
    expect(firstText).not.toContain(PDF_BODY_MARKER);
    expect(firstText).not.toContain(REVIEW_BODY_MARKER);
    // frontmatter 里的 name/description 来自用户文件；正文与代码内没有隐藏提示词塞进 system。
    expect(firstText).not.toContain("# PDF 正文");
    expect(firstText).not.toContain("步骤 1…");
    // 目录只出现一次（不重复注入目录）。
    expect(firstRequest.messages.filter((message) => message.content.includes("可用技能目录"))).toHaveLength(1);

    // 3) 请求里带 skill 工具 schema（6 个内置 + skill），参数要求 name。
    const toolNames = (firstRequest.tools ?? []).map((spec) => spec.name);
    expect(toolNames).toEqual(["read", "write", "edit", "bash", "glob", "grep", SKILL_TOOL_NAME]);
    const skillSpec = (firstRequest.tools ?? []).find((spec) => spec.name === SKILL_TOOL_NAME);
    expect(skillSpec?.parameters["required"]).toEqual(["name"]);

    // 4) 模型调用 skill：工具结果 = SKILL.md 全文；下一请求的工具消息里带全文（只此一次）。
    const toolResult = events.find((event) => event.type === "tool_result");
    expect(toolResult).toBeDefined();
    if (toolResult?.type !== "tool_result") throw new Error("unexpected");
    expect(toolResult.name).toBe(SKILL_TOOL_NAME);
    expect(toolResult.ok).toBe(true);
    expect(toolResult.content).toBe(readFileSync(pdfPath, "utf8"));
    expect(toolResult.content).toContain(PDF_BODY_MARKER);

    const secondRequest = provider.requests[1]!;
    const toolMessages = secondRequest.messages.filter((message) => message.role === "tool");
    expect(toolMessages).toHaveLength(1);
    expect(toolMessages[0]?.name).toBe(SKILL_TOOL_NAME);
    expect(toolMessages[0]?.content).toBe(readFileSync(pdfPath, "utf8"));
    const secondText = requestText(secondRequest);
    expect(secondText).toContain(PDF_BODY_MARKER);
    // 未被加载的 review 全文仍不在上下文（按需，不是全量预加载）。
    expect(secondText).not.toContain(REVIEW_BODY_MARKER);
    expect(secondRequest.messages.filter((message) => message.role === "system")).toEqual([
      { role: "system", content: "SYSTEM_ONLY_原文\n" },
    ]);

    // 5) 会话树：注入块（kind=skills）只含目录；工具记录含全文；system 不是会话消息，无隐藏块。
    const records = readSession(session.file);
    const injectedRecords = records.filter((record) => record.role === "injected");
    expect(injectedRecords).toHaveLength(1);
    expect(injectedRecords[0]).toMatchObject({ kind: "skills", label: SKILL_CATALOG_LABEL });
    expect(injectedRecords[0]?.content).not.toContain(PDF_BODY_MARKER);
    const toolRecord = records.find((record) => record.role === "tool");
    expect(toolRecord?.content).toContain(PDF_BODY_MARKER);
    expect(records.some((record) => (record.role as string) === "system")).toBe(false);
  });

  test("后续回合不重复注入目录；目录变化时下一回合追加新块（旧块保留）", async () => {
    writeProjectSkill("pdf", skillFile("pdf", "整理 PDF 文档", `正文 ${PDF_BODY_MARKER}`));
    const session = makeSession();

    // 第一回合：只回复（不加载全文）。
    const provider1 = new ScriptedProvider([reply("第一回合")]);
    const events1 = await collect(
      runTurn({ provider: provider1, cwd: projectDir, session, sonarHome, system: "S" }, "第一问"),
    );
    expect(events1.filter((event) => event.type === "injected")).toHaveLength(1);

    // 第二回合（同一会话，技能未变）：不追加新注入块；请求里目录只出现一次，仍无全文。
    const provider2 = new ScriptedProvider([reply("第二回合")]);
    const events2 = await collect(
      runTurn({ provider: provider2, cwd: projectDir, session, sonarHome, system: "S" }, "第二问"),
    );
    expect(events2.filter((event) => event.type === "injected")).toHaveLength(0);
    const secondText = requestText(provider2.requests[0]!);
    expect(provider2.requests[0]!.messages.filter((m) => m.content.includes("可用技能目录"))).toHaveLength(1);
    expect(secondText).not.toContain(PDF_BODY_MARKER);

    // 第三回合：新增技能 → 追加新目录块（包含新技能），旧块仍在历史里。
    writeGlobalSkill("extra", skillFile("extra", "新增技能", "EXTRA_BODY_MARKER"));
    const provider3 = new ScriptedProvider([reply("第三回合")]);
    const events3 = await collect(
      runTurn({ provider: provider3, cwd: projectDir, session, sonarHome, system: "S" }, "第三问"),
    );
    const injected3 = events3.filter((event) => event.type === "injected");
    expect(injected3).toHaveLength(1);
    const injectedEvent = injected3[0]!;
    if (injectedEvent.type !== "injected") throw new Error("unexpected");
    expect(injectedEvent.kind).toBe("skills");
    expect(injectedEvent.content).toContain("extra");
    expect(injectedEvent.content).toContain("新增技能");
    const records = readSession(session.file);
    const skillRecords = records.filter((record) => record.role === "injected" && record.kind === "skills");
    expect(skillRecords).toHaveLength(2);
    expect(skillRecords[0]?.content).not.toContain("extra");
    expect(skillRecords[1]?.content).toContain("extra");
    // 新目录进入第三回合请求，但全文仍未预加载。
    const thirdText = requestText(provider3.requests[0]!);
    expect(thirdText).toContain("新增技能");
    expect(thirdText).not.toContain("EXTRA_BODY_MARKER");
  });

  test("无技能：不注入、不报错、不注册 skill 工具（保持 6 个内置工具）", async () => {
    const provider = new ScriptedProvider([reply("直接回答")]);
    const session = makeSession();
    const events = await collect(
      runTurn(
        { provider, cwd: projectDir, tools: createBuiltinTools(), session, sonarHome, system: "S" },
        "你好",
      ),
    );
    expect(events.some((event) => event.type === "injected")).toBe(false);
    expect(events.some((event) => event.type === "error")).toBe(false);
    expect(events.at(-1)?.type).toBe("done");
    const request = provider.requests[0]!;
    expect((request.tools ?? []).map((spec) => spec.name)).toEqual([
      "read",
      "write",
      "edit",
      "bash",
      "glob",
      "grep",
    ]);
    expect(requestText(request)).not.toContain("可用技能目录");
    expect(request.messages[0]).toEqual({ role: "system", content: "S" });
  });

  test("未提供 sonarHome 的嵌入式调用：不启用技能（不注入、不加 skill 工具）", async () => {
    writeProjectSkill("pdf", skillFile("pdf", "整理 PDF 文档", PDF_BODY_MARKER));
    const provider = new ScriptedProvider([reply("ok")]);
    const events = await collect(
      runTurn({ provider, cwd: projectDir, tools: createBuiltinTools(), system: "S" }, "hi"),
    );
    expect(events.some((event) => event.type === "injected")).toBe(false);
    const request = provider.requests[0]!;
    expect((request.tools ?? []).map((spec) => spec.name)).not.toContain(SKILL_TOOL_NAME);
    expect(requestText(request)).not.toContain("可用技能目录");
    expect(requestText(request)).not.toContain(PDF_BODY_MARKER);
  });

  test("skill 工具按名称穿越负载：返回中文错误结果（不读取外部文件、不崩）", async () => {
    writeProjectSkill("pdf", skillFile("pdf", "整理 PDF 文档", PDF_BODY_MARKER));
    const provider = new ScriptedProvider([
      skillCall("call_bad", '{"name":"../../etc/passwd"}'),
      reply("好的"),
    ]);
    const events = await collect(
      runTurn({ provider, cwd: projectDir, sonarHome, system: "S" }, "读个奇怪的名字"),
    );
    const toolResult = events.find((event) => event.type === "tool_result");
    expect(toolResult).toBeDefined();
    if (toolResult?.type !== "tool_result") throw new Error("unexpected");
    expect(toolResult.ok).toBe(false);
    expect(toolResult.content).toContain("非法的技能名");
    // 下一请求携带失败结果，继续回合直到最终回复（不崩）。
    expect(events.at(-1)?.type).toBe("done");
    expect(requestText(provider.requests[1]!)).toContain("非法的技能名");
    expect(requestText(provider.requests[1]!)).not.toContain(PDF_BODY_MARKER);
  });

  test("已有自定义 skill 工具时不会重复注册（内置工具名唯一）", async () => {
    writeProjectSkill("pdf", skillFile("pdf", "整理 PDF 文档", PDF_BODY_MARKER));
    let calls = 0;
    const customTool = {
      ...createSkillTool({ cwd: projectDir, sonarHome }),
      execute: () => {
        calls += 1;
        return { ok: true, content: "自定义 skill 工具结果" };
      },
    };
    const provider = new ScriptedProvider([skillCall("call_1", '{"name":"pdf"}'), reply("完")]);
    const events = await collect(
      runTurn({ provider, cwd: projectDir, tools: [customTool], sonarHome, system: "S" }, "加载"),
    );
    expect((provider.requests[0]!.tools ?? []).filter((spec) => spec.name === SKILL_TOOL_NAME)).toHaveLength(1);
    const toolResult = events.find((event) => event.type === "tool_result");
    if (toolResult?.type === "tool_result") expect(toolResult.content).toBe("自定义 skill 工具结果");
    expect(calls).toBe(1);
  });
});
