/**
 * 原生扩充模块的纯 JS 替代实现。
 *
 * 来源：这些函数的语义来自 oh-my-pi `packages/natives`（MIT，见 packages/tui/LICENSE）与
 * `packages/tui/src/text/width.ts`、`text/highlight.ts`、`text/diff.ts` 的调用约定；
 * 声呐 fork 后不加载任何原生插件，全部改为纯 JS/运行时内置能力实现：
 *
 * - 宽度/裁剪/换行：UAX#11 宽字符表 + grapheme 切分；
 * - 语法高亮：按语言的轻量词法扫描（常用关键字/字符串/数字/注释/函数名）；
 * - 词级差异：词元 LCS；
 * - mermaid：声呐 v1 明确不支持（见 TUI-REPLICA-SPEC「不做 mermaid」），渲染时抛错由调用方降级为代码块；
 * - 内联图片（SIXEL）：声呐 v1 不做内联图片，编码返回失败；
 * - Windows 控制台专用接口：纯 JS 下退化为不使用原生控制台输入读取（POSIX PTY 正常）。
 */
import { escapeLength } from "./ansi-escape.ts";
import { segmentGraphemes } from "./graphemes.ts";
import { SgrState } from "../text/ansi.ts";
import { SONAR_ZH_COPY } from "../copy.zh.ts";

// ─── 宽度 ────────────────────────────────────────────────────────────────────

/** 省略号种类（与调用方 width.ts 的 `nativeEllipsis` 对应）。 */
export const Ellipsis = {
	Unicode: "…",
	Ascii: "...",
	Omit: "",
} as const;
export type Ellipsis = (typeof Ellipsis)[keyof typeof Ellipsis];

let hangulCompatJamoWidth: number = 0;

/** 记录 Hangul 兼容 Jamo 的宽度档位（0=平台默认，1/2=窄/宽，3=Unicode）；纯 JS 宽度表按 Unicode 处理。 */
export function setHangulCompatJamoWidthOverride(value: number): void {
	hangulCompatJamoWidth = value;
}

function isZeroWidthCodePoint(cp: number): boolean {
	if (cp === 0) return true;
	if (cp < 0x20 || (cp >= 0x7f && cp < 0xa0)) return true;
	if (cp >= 0x0300 && cp <= 0x036f) return true;
	if (cp >= 0x1ab0 && cp <= 0x1aff) return true;
	if (cp >= 0x1dc0 && cp <= 0x1dff) return true;
	if (cp >= 0x200b && cp <= 0x200f) return true;
	if (cp >= 0x202a && cp <= 0x202e) return true;
	if (cp >= 0x2060 && cp <= 0x206f) return true;
	if (cp >= 0x20d0 && cp <= 0x20ff) return true;
	if (cp >= 0xfe00 && cp <= 0xfe0f) return true;
	if (cp >= 0xfe20 && cp <= 0xfe2f) return true;
	if (cp === 0xfeff) return true;
	if (cp >= 0xe0100 && cp <= 0xe01ef) return true;
	return false;
}

function isWideCodePoint(cp: number): boolean {
	if (cp < 0x1100) return false;
	return (
		cp <= 0x115f ||
		cp === 0x2329 ||
		cp === 0x232a ||
		(cp >= 0x2e80 && cp <= 0x303e) ||
		(cp >= 0x3041 && cp <= 0x33ff) ||
		(cp >= 0x3400 && cp <= 0x4dbf) ||
		(cp >= 0x4e00 && cp <= 0x9fff) ||
		(cp >= 0xa000 && cp <= 0xa4cf) ||
		(cp >= 0xa960 && cp <= 0xa97f) ||
		(cp >= 0xac00 && cp <= 0xd7a3) ||
		(cp >= 0xf900 && cp <= 0xfaff) ||
		(cp >= 0xfe10 && cp <= 0xfe19) ||
		(cp >= 0xfe30 && cp <= 0xfe6f) ||
		(cp >= 0xff00 && cp <= 0xff60) ||
		(cp >= 0xffe0 && cp <= 0xffe6) ||
		(cp >= 0x1f000 && cp <= 0x1faff) ||
		(cp >= 0x20000 && cp <= 0x3fffd)
	);
}

/** 一个 grapheme 占用的终端列数。 */
function graphemeWidth(segment: string, tabWidth: number): number {
	if (segment === "\t") return tabWidth;
	if (segment === "\n" || segment === "\r") return 0;
	let wide = false;
	let seen = 0;
	for (const char of segment) {
		const cp = char.codePointAt(0);
		if (cp === undefined) continue;
		if (isZeroWidthCodePoint(cp)) continue;
		seen++;
		if (isWideCodePoint(cp) || cp >= 0x1f000) wide = true;
	}
	if (seen === 0) return 0;
	return wide ? 2 : seen;
}

interface Chunk {
	readonly escape: boolean;
	readonly text: string;
	readonly width: number;
}

/** 把带样式的文本切成转义序列（零宽）和 grapheme（带列宽）。 */
function chunksOf(text: string, tabWidth: number): Chunk[] {
	const out: Chunk[] = [];
	const pushPlain = (plain: string): void => {
		if (plain === "") return;
		for (const { segment } of segmentGraphemes(plain)) {
			out.push({ escape: false, text: segment, width: graphemeWidth(segment, tabWidth) });
		}
	};
	let plainStart = 0;
	for (let i = 0; i < text.length; ) {
		if (text.charCodeAt(i) === 0x1b) {
			const length = escapeLength(text, i);
			if (length > 0) {
				pushPlain(text.slice(plainStart, i));
				out.push({ escape: true, text: text.slice(i, i + length), width: 0 });
				i += length;
				plainStart = i;
				continue;
			}
		}
		i++;
	}
	pushPlain(text.slice(plainStart));
	return out;
}

/** `text` 在终端上占用的列数（转义序列零宽，tab 展开为 `tabWidth`）。 */
export function visibleWidth(text: string, tabWidth = 3): number {
	let total = 0;
	for (const chunk of chunksOf(text, tabWidth)) total += chunk.width;
	return total;
}

/** 从第 `start` 列起取 `length` 列，保留转义序列与生效样式。 */
export function sliceWithWidth(
	text: string,
	start: number,
	length: number,
	strict: boolean,
	tabWidth = 3,
): { text: string; width: number } {
	if (length <= 0) return { text: "", width: 0 };
	const end = start + length;
	let col = 0;
	let started = false;
	let prefix = "";
	let out = "";
	let width = 0;
	for (const chunk of chunksOf(text, tabWidth)) {
		if (chunk.escape) {
			if (started) out += chunk.text;
			else prefix += chunk.text;
			continue;
		}
		const next = col + chunk.width;
		if (chunk.width === 0) {
			if (started) out += chunk.text;
			col = next;
			continue;
		}
		if (next <= start || col >= end) {
			col = next;
			continue;
		}
		const straddlesStart = col < start;
		const straddlesEnd = next > end;
		col = next;
		if (strict && (straddlesStart || straddlesEnd)) continue;
		if (!started) {
			out += prefix;
			started = true;
		}
		out += chunk.text;
		width += chunk.width;
	}
	return { text: out, width };
}

/** 截断到 `cells` 列，超长时加 `ellipsis`；`pad` 时补空格到恰好 `cells` 列。 */
export function truncateToWidth(
	text: string,
	cells: number,
	ellipsis: Ellipsis,
	pad: boolean,
	tabWidth = 3,
): string {
	const chunks = chunksOf(text, tabWidth);
	let total = 0;
	for (const chunk of chunks) total += chunk.width;
	const limit = Math.max(0, cells);
	if (total <= limit) return pad ? `${text}${" ".repeat(limit - total)}` : text;
	const ellipsisWidth = visibleWidth(ellipsis, tabWidth);
	const budget = Math.max(0, limit - ellipsisWidth);
	let out = "";
	let width = 0;
	for (const chunk of chunks) {
		if (chunk.escape) {
			out += chunk.text;
			continue;
		}
		if (chunk.width === 0) {
			out += chunk.text;
			continue;
		}
		if (width + chunk.width > budget) break;
		out += chunk.text;
		width += chunk.width;
	}
	const reset = out.includes("\x1b[") ? "\x1b[0m" : "";
	let result = `${out}${reset}${ellipsis}`;
	if (pad) {
		const used = width + Math.min(ellipsisWidth, limit);
		if (used < limit) result += " ".repeat(limit - used);
	}
	return result;
}

function isWhitespaceSegment(text: string): boolean {
	return /^\s+$/u.test(text);
}

function isWideSegment(text: string): boolean {
	for (const char of text) {
		const cp = char.codePointAt(0);
		if (cp !== undefined && (isWideCodePoint(cp) || cp >= 0x1f000)) return true;
	}
	return false;
}

/** 把带 ANSI 样式的文本按 `width` 列折行：按词/CJK 边界折，超长词硬折；样式跨行保留。 */
export function wrapTextWithAnsi(text: string, width: number, tabWidth = 3): string[] {
	if (width <= 0) return [];
	const rows: string[] = [];
	const state = new SgrState();
	for (const line of text.split("\n")) {
		const chunks = chunksOf(line, tabWidth);
		let row: Chunk[] = [];
		let rowWidth = 0;
		let rowOpen = state.open();
		const emit = (head: Chunk[]): void => {
			let textOut = "";
			for (const chunk of head) textOut += chunk.text;
			rows.push(`${rowOpen}${textOut}`);
			rowOpen = state.open();
		};
		const rowWidthOf = (list: readonly Chunk[]): number => list.reduce((sum, chunk) => sum + chunk.width, 0);
		for (const chunk of chunks) {
			if (chunk.escape) {
				state.feed(chunk.text);
				row.push(chunk);
				continue;
			}
			if (chunk.width === 0) {
				row.push(chunk);
				continue;
			}
			if (rowWidth + chunk.width > width && rowWidth > 0) {
				let breakAt = row.length;
				for (let i = row.length - 1; i >= 0; i--) {
					const candidate = row[i]!;
					if (!candidate.escape && (isWhitespaceSegment(candidate.text) || isWideSegment(candidate.text))) {
						breakAt = i + 1;
						break;
					}
				}
				let head = row.slice(0, breakAt);
				let tail = row.slice(breakAt);
				while (
					head.length > 0 &&
					!head[head.length - 1]!.escape &&
					isWhitespaceSegment(head[head.length - 1]!.text)
				) {
					head = head.slice(0, -1);
				}
				while (tail.length > 0 && !tail[0]!.escape && isWhitespaceSegment(tail[0]!.text)) {
					tail = tail.slice(1);
				}
				if (head.length > 0) emit(head);
				row = tail;
				rowWidth = rowWidthOf(row);
				if (rowWidth + chunk.width > width && rowWidth > 0) {
					emit(row);
					row = [];
					rowWidth = 0;
				}
			}
			row.push(chunk);
			rowWidth += chunk.width;
		}
		emit(row);
		state.reset();
	}
	return rows.length === 0 ? [""] : rows;
}

// ─── 语法高亮 ──────────────────────────────────────────────────────────────

export interface HighlightColors {
	readonly comment: string;
	readonly keyword: string;
	readonly function: string;
	readonly variable: string;
	readonly string: string;
	readonly number: string;
	readonly type: string;
	readonly operator: string;
	readonly punctuation: string;
	readonly inserted: string;
	readonly deleted: string;
}

const LANG_ALIASES: Readonly<Record<string, string>> = {
	ts: "typescript",
	tsx: "typescript",
	typescript: "typescript",
	js: "javascript",
	jsx: "javascript",
	javascript: "javascript",
	mjs: "javascript",
	cjs: "javascript",
	json: "json",
	jsonc: "json",
	py: "python",
	python: "python",
	sh: "bash",
	bash: "bash",
	shell: "bash",
	zsh: "bash",
	go: "go",
	golang: "go",
	rs: "rust",
	rust: "rust",
	md: "markdown",
	markdown: "markdown",
	yml: "yaml",
	yaml: "yaml",
	toml: "toml",
	sql: "sql",
	html: "html",
	css: "css",
	c: "c",
	h: "c",
	cpp: "cpp",
	"c++": "cpp",
	cc: "cpp",
	hpp: "cpp",
	java: "java",
	rb: "ruby",
	ruby: "ruby",
	php: "php",
	diff: "diff",
	patch: "diff",
};

const KEYWORDS: Readonly<Record<string, readonly string[]>> = {
	typescript: [
		"abstract","as","async","await","break","case","catch","class","const","constructor","continue","debugger","declare","default","delete","do","else","enum","export","extends","false","finally","for","from","function","get","if","implements","import","in","instanceof","interface","keyof","let","namespace","new","null","of","private","protected","public","readonly","return","set","static","super","switch","this","throw","true","try","type","typeof","undefined","var","void","while","with","yield",
	],
	javascript: [
		"async","await","break","case","catch","class","const","continue","debugger","default","delete","do","else","export","extends","false","finally","for","from","function","get","if","import","in","instanceof","let","new","null","of","return","set","static","super","switch","this","throw","true","try","typeof","undefined","var","void","while","with","yield",
	],
	python: [
		"and","as","assert","async","await","break","class","continue","def","del","elif","else","except","False","finally","for","from","global","if","import","in","is","lambda","None","nonlocal","not","or","pass","raise","return","True","try","while","with","yield",
	],
	bash: [
		"case","do","done","elif","else","esac","fi","for","function","if","in","select","then","until","while","export","local","readonly","declare","return","exit","echo","cd","set","unset","source","alias",
	],
	go: [
		"break","case","chan","const","continue","default","defer","else","fallthrough","for","func","go","goto","if","import","interface","map","package","range","return","select","struct","switch","type","var","true","false","nil",
	],
	rust: [
		"as","async","await","break","const","continue","crate","dyn","else","enum","extern","false","fn","for","if","impl","in","let","loop","match","mod","move","mut","pub","ref","return","self","Self","static","struct","super","trait","true","type","unsafe","use","where","while",
	],
	json: ["true", "false", "null"],
	sql: [
		"select","from","where","insert","into","values","update","set","delete","create","table","drop","alter","join","left","right","inner","outer","on","and","or","not","null","order","by","group","having","limit","as","distinct","union","all",
	],
	java: [
		"abstract","boolean","break","byte","case","catch","char","class","const","continue","default","do","double","else","enum","extends","final","finally","float","for","if","implements","import","instanceof","int","interface","long","native","new","package","private","protected","public","return","short","static","super","switch","synchronized","this","throw","throws","try","void","volatile","while","true","false","null",
	],
	ruby: [
		"alias","and","begin","break","case","class","def","defined?","do","else","elsif","end","ensure","false","for","if","in","module","next","nil","not","or","redo","rescue","retry","return","self","super","then","true","undef","unless","until","when","while","yield",
	],
	php: [
		"abstract","and","array","as","break","callable","case","catch","class","clone","const","continue","declare","default","do","echo","else","elseif","empty","enddeclare","endfor","endforeach","endif","endswitch","endwhile","extends","final","finally","fn","for","foreach","function","global","if","implements","include","instanceof","interface","isset","list","namespace","new","or","print","private","protected","public","require","return","static","switch","throw","trait","try","unset","use","var","while","xor","yield",
	],
};

function normalizeLanguage(lang: string | undefined | null): string | undefined {
	if (lang === undefined || lang === null) return undefined;
	const normalized = LANG_ALIASES[lang.trim().toLowerCase()];
	return normalized;
}

/** `lang` 是否有高亮支持。 */
export function supportsLanguage(lang: string): boolean {
	return normalizeLanguage(lang) !== undefined;
}

/** 预热的纯 JS 实现是即时完成的，保留 Promise 形态兼容调用方。 */
export function warmHighlighter(): Promise<undefined> {
	return Promise.resolve(undefined);
}

interface TokenRule {
	readonly kind: keyof HighlightColors;
	readonly pattern: RegExp;
}

const COMMENT_LINE = /\/\/[^\n]*/y;
const COMMENT_BLOCK = /\/\*[\s\S]*?\*\//y;

function rulesFor(lang: string): TokenRule[] {
	const keywords = KEYWORDS[lang] ?? [];
	const keywordPattern = new RegExp(
		keywords.length === 0 ? "(?!x)x" : `\\b(?:${keywords.map(escapeRegExp).join("|")})\\b`,
		"y",
	);
	const rules: TokenRule[] = [];
	if (lang === "python" || lang === "bash" || lang === "ruby" || lang === "yaml" || lang === "toml") {
		rules.push({ kind: "comment", pattern: /#[^\n]*/y });
	} else if (lang === "markdown") {
		rules.push({ kind: "comment", pattern: /<!--[\s\S]*?-->/y });
	} else if (lang === "html") {
		rules.push({ kind: "comment", pattern: /<!--[\s\S]*?-->/y });
	} else if (lang !== "diff") {
		rules.push({ kind: "comment", pattern: COMMENT_LINE });
		rules.push({ kind: "comment", pattern: COMMENT_BLOCK });
	}
	if (lang === "python") {
		rules.push({ kind: "string", pattern: /(?:[rbfRBF]{0,2})("""[\s\S]*?"""|'''[\s\S]*?'''|"(?:\\.|[^"\\\n])*"|'(?:\\.|[^'\\\n])*')/y });
	} else if (lang === "json") {
		rules.push({ kind: "string", pattern: /"(?:\\.|[^"\\\n])*"/y });
	} else {
		rules.push({ kind: "string", pattern: /"(?:\\.|[^"\\\n])*"/y });
		rules.push({ kind: "string", pattern: /'(?:\\.|[^'\\\n])*'/y });
		rules.push({ kind: "string", pattern: /`(?:\\.|[^`\\])*`/y });
	}
	rules.push({ kind: "number", pattern: /\b(?:0x[0-9a-fA-F]+|0b[01]+|0o[0-7]+|\d+(?:\.\d+)?(?:[eE][+-]?\d+)?)\b/y });
	rules.push({ kind: "keyword", pattern: keywordPattern });
	rules.push({ kind: "function", pattern: /[A-Za-z_$][\w$]*(?=\s*\()/y });
	rules.push({ kind: "type", pattern: /\b[A-Z][A-Za-z0-9_$]*\b/y });
	rules.push({ kind: "variable", pattern: /[A-Za-z_$][\w$]*/y });
	rules.push({ kind: "operator", pattern: /(?:===|!==|==|!=|<=|>=|=>|&&|\|\||\?\?|[-+*/%=<>!&|^~?:]+)/y });
	rules.push({ kind: "punctuation", pattern: /[{}()[\].,;]/y });
	return rules;
}

function escapeRegExp(text: string): string {
	return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function highlightSegment(code: string, lang: string, colors: HighlightColors): string {
	const rules = rulesFor(lang);
	let out = "";
	let i = 0;
	while (i < code.length) {
		const rest = code.slice(i);
		let matched: { kind: keyof HighlightColors; text: string } | undefined;
		for (const rule of rules) {
			rule.pattern.lastIndex = 0;
			const result = rule.pattern.exec(rest);
			if (result !== null && result.index === 0 && result[0].length > 0) {
				matched = { kind: rule.kind, text: result[0] };
				break;
			}
		}
		if (matched === undefined) {
			// 空白/未知字符原样输出，保持总长度与原文一致。
			const char = String.fromCodePoint(code.codePointAt(i) ?? 0);
			out += char;
			i += char.length;
			continue;
		}
		if (matched.kind === "variable") out += matched.text;
		else out += `${colors[matched.kind]}${matched.text}${RESET}`;
		i += matched.text.length;
	}
	return out;
}

const RESET = "\x1b[0m";

/** 把源码染成 sentinel 色（调用方用 `SpanReader` 读回成主题 token span）。 */
export function highlightCode(code: string, lang: string | undefined | null, colors: HighlightColors): string {
	const resolved = normalizeLanguage(lang);
	if (resolved === undefined) return code;
	return highlightSegment(code, resolved, colors);
}

/** 增量高亮器：保留 omp 的接口（推送换行终止的片段，返回可读的完整行）；纯 JS 实现按块重扫。 */
export class HighlightStream {
	readonly #lang: string | undefined;
	readonly #colors: HighlightColors;

	constructor(lang: string | undefined | null, colors: HighlightColors) {
		this.#lang = normalizeLanguage(lang);
		this.#colors = colors;
	}

	/** 该语言是否有高亮。 */
	get supported(): boolean {
		return this.#lang !== undefined;
	}

	/** 推入新片段并返回其染色文本（调用方按换行切分）。 */
	push(chunk: string): string {
		if (this.#lang === undefined) return chunk;
		return highlightSegment(chunk, this.#lang, this.#colors);
	}

	/** 预览尚未消费的尾部（不推进状态）；纯 JS 扫描无状态，与 push 相同。 */
	preview(tail: string): string {
		return this.push(tail);
	}
}

// ─── 词级差异 ───────────────────────────────────────────────────────────────

export interface DiffChange {
	readonly value: string;
	readonly added?: boolean;
	readonly removed?: boolean;
}

/** 词级 diff（近似 jsdiff `diffWords`）：保留空白 token，标出新增/删除的词元。 */
export function diffWords(oldText: string, newText: string): DiffChange[] {
	const tokenize = (text: string): string[] => text.match(/\s+|\w+|[^\w\s]+/gu) ?? [];
	const a = tokenize(oldText);
	const b = tokenize(newText);
	const n = a.length;
	const m = b.length;
	const lcs: Uint32Array[] = Array.from({ length: n + 1 }, () => new Uint32Array(m + 1));
	for (let i = n - 1; i >= 0; i--) {
		const row = lcs[i]!;
		const next = lcs[i + 1]!;
		for (let j = m - 1; j >= 0; j--) {
			row[j] = a[i] === b[j] ? (next[j + 1] ?? 0) + 1 : Math.max(next[j] ?? 0, row[j + 1] ?? 0);
		}
	}
	const changes: DiffChange[] = [];
	const push = (value: string, added?: boolean, removed?: boolean): void => {
		if (value === "") return;
		const last = changes[changes.length - 1];
		if (last && last.added === added && last.removed === removed) {
			changes[changes.length - 1] = { ...last, value: last.value + value };
			return;
		}
		changes.push({ value, ...(added ? { added } : {}), ...(removed ? { removed } : {}) });
	};
	let i = 0;
	let j = 0;
	while (i < n && j < m) {
		if (a[i] === b[j]) {
			push(a[i]!);
			i++;
			j++;
		} else if ((lcs[i + 1]?.[j] ?? 0) >= (lcs[i]?.[j + 1] ?? 0)) {
			push(a[i]!, false, true);
			i++;
		} else {
			push(b[j]!, true, false);
			j++;
		}
	}
	while (i < n) push(a[i++]!, false, true);
	while (j < m) push(b[j++]!, true, false);
	return changes;
}

// ─── mermaid（声呐 v1 不做） ────────────────────────────────────────────────

export interface MermaidRenderOptions {
	readonly colorMode?: "none" | "ansi" | "truecolor";
	readonly direction?: "TD" | "LR";
	readonly theme?: Readonly<Record<string, string>>;
}

/** 声呐 v1 不渲染 mermaid（TUI-REPLICA-SPEC：不做 mermaid/SVG）；抛错让调用方退回代码块。 */
export function renderMermaidAscii(_source?: string, _options?: MermaidRenderOptions): string {
	throw new Error(SONAR_ZH_COPY.fallback.mermaidUnsupported);
}

// ─── 内联图片 SIXEL（声呐 v1 不做） ────────────────────────────────────────

/** 声呐 v1 不做内联图片；编码请求直接失败，调用方会退回文本占位行。 */
export function encodeSixelAsync(
	_bytes: Uint8Array,
	_targetWidthPx: number,
	_targetHeightPx: number,
	_backgroundRgb: number,
): Promise<string> {
	return Promise.reject(new Error(SONAR_ZH_COPY.fallback.sixelUnsupported));
}

// ─── Windows 控制台（纯 JS 退化） ──────────────────────────────────────────

export function enableConsoleVtInput(): number | null {
	return null;
}

export function restoreConsoleInputMode(_mode: number): void {
	// 纯 JS 分支不改变控制台模式。
}

export interface ConsoleInputReaderLike {
	stop(): void;
}

export function startConsoleInputReader(
	_listener: (
		error: unknown,
		chunk: { readonly columns?: number; readonly rows?: number; readonly text?: string },
	) => void,
): ConsoleInputReaderLike | null {
	return null;
}

export function isolateThreadStartsFromConsole(): boolean {
	return true;
}
