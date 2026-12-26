/**
 * 终端界面使用的样式/属性类型（纯类型，无运行时协议代码）。
 *
 * 来源：类型定义摘自 oh-my-pi（MIT，见 packages/tui/LICENSE）上游 wire 包与 rich-text/shell-viz；
 * 声呐 fork 后不实现原生终端表面协议，只保留终端渲染器绘制组件所需的声明式属性类型，
 * 并把上游类型命名改为 `Wire*`。
 */

export interface RichTextPixelSize {
	readonly w: number;
	readonly h: number;
}

export type RichTextAtom =
	| { readonly type: "secret"; readonly id: string; readonly n?: number; readonly ephemeral?: boolean; readonly ref?: string }
	| { readonly type: "image"; readonly n: number; readonly ref?: number; readonly dims?: RichTextPixelSize; readonly blob?: string; readonly link?: string }
	| { readonly type: "video"; readonly n: number; readonly ref?: number; readonly dims?: RichTextPixelSize; readonly blob?: string; readonly link?: string }
	| { readonly type: "audio"; readonly n: number; readonly ref?: number; readonly duration?: number; readonly waveform?: readonly number[]; readonly link?: string }
	| { readonly type: "paste"; readonly n: number; readonly ref?: number; readonly content: string | readonly unknown[]; readonly wrapped?: boolean }
	| { readonly type: "model"; readonly selector: string; readonly agent?: string; readonly name: string }
	| { readonly type: "skill"; readonly name: string; readonly path?: string }
	| { readonly type: "mention"; readonly url: string; readonly category: string; readonly label: string; readonly fallbackLabel?: string; readonly agent?: string };

export type RichTextNode = { readonly type: "md"; readonly data: string } | RichTextAtom;
export type RichTextPart = string | RichTextNode;
export type RichText = RichTextPart | readonly RichText[];

export type ShellTraceState = unknown;

export interface ShellVizSegment {
	text: string;
	active?: boolean;
	state?: ShellTraceState;
	executedAtNs?: number;
	executionSeq?: number;
	style?: string;
	node?: string;
	executionNode?: string;
	range?: [number, number];
	tip?: string;
	expanded?: string;
	language?: string;
}
export interface ShellVizEffect { kind: "network" | "write" | "destructive" | "secret" | "privilege" | "background"; glyph: string; label: string; why: string }
export interface ShellVizRow {
	id: string;
	depth: number;
	node?: string;
	range?: [number, number];
	active?: boolean;
	role?: "stmt" | "head" | "mid" | "tail" | "raw" | "document";
	state?: ShellTraceState;
	segments: ShellVizSegment[];
	effects: ShellVizEffect[];
	executedAtNs?: number;
	executionSeq?: number;
	meta?: string;
	detail?: string;
	annotations?: ShellVizWatch[];
}
export interface ShellVizWatch {
	name: string;
	value: string;
	fullLength?: number;
	scope?: string;
	scopeId?: string;
	node?: string;
	range?: [number, number];
	setterSeq?: number;
}
export interface ShellVizLayers { color: boolean; inline: boolean; idioms: boolean; effects: boolean; unwrap: boolean }
export interface ShellVizPreferences {
	view: "raw" | "pseudo";
	layers: ShellVizLayers;
	split: boolean;
	cursor?: number;
	playing: boolean;
	speed: number;
	selectedNode?: string;
	expandedNodes: string[];
}
export interface ShellVizPresentation {
	preferences: ShellVizPreferences;
	rows: ShellVizRow[];
	original: ShellVizRow[];
	output: string;
	running?: boolean;
	executing: boolean;
	watches: ShellVizWatch[];
	timeline: { length: number; cursor: number; elapsedNs: number; durationNs: number; trimmed?: boolean };
	message?: string;
}

export const WIRE_KINDS = [
	"col",
	"row",
	"card",
	"section",
	"rule",
	"spacer",
	"text",
	"md",
	"code",
	"diff",
	"ansi",
	"math",
	"image",
	"media",
	"web",
	"attachment",
	"kv",
	"table",
	"tree",
	"json",
	"badge",
	"kbd",
	"icon",
	"spinner",
	"shimmer",
	"elapsed",
	"progress",
	"rate",
	"list",
	"item",
	"tabs",
	"editor",
	"input",
	"button",
	"buttons",
	"menu",
	"doc",
	"status",
	"seg",
	"overlay",
	"toast",
	"rows",
	"picker",
	"prefs",
	"tool",
	"checklist",
	"agent",
	"chart",
	"meter",
	"effort",
	"shell",
	"el",
] as const;

export type WireKind = (typeof WIRE_KINDS)[number];

export type WireTone = "neutral" | "accent" | "info" | "success" | "warning" | "error" | "pending" | "muted" | "user";

export type WireSpace = "none" | "xs" | "sm" | "md" | "lg";

export type WireExtent = `${number}ch` | `${number}lines` | number;

export type WireEffect = "shimmer" | "pulse" | "none";

export interface WireSpan {
	t: string;
	
	from?: number;
	to?: number;
	s?: string;
	
	fg?: string;
	fx?: WireEffect;
	href?: string;
	
	status?: WireTrayStatus;
	
	hovercard?: WirePropNode;
	
	expansion?: string;
}

export type WireText = string | readonly WireSpan[];

export type WireAction = "toggle" | "copy" | "open" | "zoom" | "select" | "activate" | "annotate" | (string & {});

export type WireMenuEntry =
	| WireAction
	| { header: string }
	| {
			id: WireAction;
			label?: string;
			icon?: string;
			detail?: string;
			disabled?: boolean | string;
			danger?: boolean;
			
			hidden?: boolean;
	  };

export interface WireCommonProps {
	role?: string;
	key?: string;
	tone?: WireTone;
	hidden?: boolean;
	grow?: number;
	shrink?: number;
	basis?: "auto" | "content" | number;
	min?: { w?: WireExtent; h?: WireExtent };
	max?: { w?: WireExtent; h?: WireExtent };
	
	actions?: {
		click?: WireAction;
		dblclick?: WireAction;
		menu?: readonly WireMenuEntry[];
		hold?: readonly WireMenuEntry[];
		
		outside?: WireAction;
		
		swipe?: { left?: WireAction; right?: WireAction; up?: WireAction; down?: WireAction };
	};
	title?: string;
	
	aria?: string;
	
	href?: string;
	
	mark?: WireMark;
	
	hovercard?: WirePropNode;
	
	transition?: "layout";
	
	transitionMs?: number;
	
	motionKey?: string;
	
	chatPart?: WireChatPart;
}

export type WireMark = "pick" | "drop";

export type WireChatPart = "prompt" | "reply" | "thought" | "note" | "working" | "hud" | "queue" | "welcome" | "notice";

export type WireWrap = "word" | "char" | "none";
export type WireTruncate = "end" | "start" | "middle";
export type WireCardStatus = "pending" | "running" | "done" | "error" | "cancelled";
export type WirePreview = { lines: number } | "auto";

export interface WireColProps {
	gap?: WireSpace;
	align?: "start" | "center" | "end" | "stretch";
	
	folded?: boolean;
	
	at?: number;
	
	interrupted?: boolean;
	
	focus?: number;
	
	peek?: string;
	
	main?: WireTrayMain;
	
	quiet?: boolean;
	
	hub?: boolean;
	
	batch?: boolean;
	
	switchModel?: boolean;
	
	item?: WireTrayItem;
	
	ref?: string;
	
	status?: WireTrayStatus;
	
	waiting?: boolean;
	
	acted?: number;
	
	look?: boolean;
	
	count?: number;
	
	start?: number;
	
	now?: number;
	
	follow?: boolean;
	
	name?: string;
	
	kind?: WireFleetKind;
	
	meta?: string;
}

export type WireTrayItem = "agent" | "job" | "done";

export type WireTrayStatus = "failed" | "queued" | "running" | "done" | "stopped";

export type WireFleetKind = "agent" | "job";

export type WireTapeState = "run" | "ok" | "err";

export interface WireTapeCommand {
	
	t0: number;
	
	t1?: number;
	state: WireTapeState;
	
	name?: string;
	
	label: string;
	
	runs?: number;
}

export interface WireFleetTarget {
	kind: "file" | "agent" | "job" | "url";
	value: string;
	
	line?: number;
}

export type WireTrayMain = "idle" | "working" | "waiting";

export type WireHostChip = "place" | "git" | "pull";
export interface WireRowProps {
	gap?: WireSpace;
	align?: "start" | "center" | "baseline" | "end" | "stretch";
	justify?: "start" | "between" | "end";
	wrap?: boolean;
	
	state?: WireTapeState;
	
	ref?: string;
	
	status?: WireTrayStatus;
	
	t0?: number;
	
	t1?: number;
	
	label?: string;
	
	runs?: number;
	
	target?: WireFleetTarget;
	
	tool?: string;
	
	hostChips?: readonly WireHostChip[];
}
export interface WireCardProps {
	
	head?: WireText;
	
	icon?: string;
	
	meta?: WireText;
	status?: WireCardStatus;
	collapsible?: boolean;
	collapsed?: boolean;
	
	preview?: WirePreview;
	selected?: boolean;
	inset?: boolean;
	
	variant?: "bare";
	
	kind?: "image" | "video" | "audio" | "paste";
	
	expansion?: string;
}
export interface WireSectionProps {
	head?: WireText;
	collapsible?: boolean;
	collapsed?: boolean;
	
	took?: number;
}
export interface WireRuleProps {
	label?: WireText;
}
export interface WireSpacerProps {
	size?: WireSpace;
}
export interface WireTextProps {
	text?: string;
	spans?: readonly WireSpan[];
	
	spend?: { readonly paid: number; readonly subscription: number };
	wrap?: WireWrap;
	truncate?: WireTruncate;
	lines?: number;
	measure?: "prose" | "fill";
}
export interface WireMarkdownProps {
	text?: string;
	
	stream?: boolean;
	
	marks?: readonly WireSpan[];
	
	links?: readonly string[];
}

export interface WireDocComment {
	
	id: string;
	
	quote: string;
	
	at?: number;
	note: string;
}

export interface WireDocProps {
	
	text?: string;
	
	edit?: boolean;
	
	comment?: boolean;
	comments?: readonly WireDocComment[];
	
	jump?: { heading: number; n: number };
}

export interface WireCodeMark {
	line: number;
	tone?: WireTone;
	heat?: number;
	
	wash?: readonly number[];
}

export interface WireCodeFold {
	
	from: number;
	to: number;
	
	label?: string;
	
	note?: WireText;
	
	tone?: WireTone;
	
	open?: boolean;
	
	hovercard?: WirePropNode;
}
export interface WireCodeProps {
	text?: string;
	
	lang?: string;
	
	path?: string;
	
	start?: number;
	
	nums?: readonly number[];
	numbers?: boolean;
	
	marks?: readonly WireCodeMark[];
	wrap?: boolean;
	
	preview?: WirePreview;
	
	folds?: readonly WireCodeFold[];
	
	overview?: boolean;
}
export interface WireDiffHunk {
	oldStart: number;
	newStart: number;
	lines: readonly string[];
}
export interface WireDiffProps {
	
	text?: string;
	hunks?: readonly WireDiffHunk[];
	
	path?: string;
	
	lang?: string;
	mode?: "unified" | "split" | "auto";
	
	wrap?: boolean;
	
	stream?: boolean;
}
export interface WireAnsiProps {
	
	text?: string;
	
	follow?: boolean;
	preview?: WirePreview;
	
	cols?: number;
}
export interface WireMathProps {
	text?: string;
	display?: boolean;
}

export type WireBuiltinImage = "omp";
export interface WireImageProps {
	
	blob?: string;
	
	builtin?: WireBuiltinImage;
	alt?: string;
	w?: number;
	h?: number;
	max?: { w?: WireExtent; h?: WireExtent };
}

export interface WireMediaProps {
	
	path: string;
	
	rev?: string;
	
	link?: string;
	
	max?: { w?: WireExtent; h?: WireExtent };
}

export interface WireWebProps {
	
	url: string;
	
	title?: string;
	
	w?: string;
	
	h?: string;
}

export interface WireAttachmentAction {
	act: string;
	
	icon?: string;
	
	title?: string;
}

export interface WireAttachmentProps {
	name: string;
	
	variant?: "chip" | "tile" | "pill";
	
	ext?: string;
	mime?: string;
	
	size?: number;
	
	meta?: string;
	
	blob?: string;
	
	path?: string;
	
	state?: "idle" | "uploading" | "processing" | "error" | "done";
	
	progress?: number;
	
	error?: string;
	
	removable?: boolean;
	
	actions?: readonly WireAttachmentAction[];
}
export interface WireKvProps {
	items: readonly { k: WireText; v: WireText }[];
	layout?: "grid" | "inline";
}
export interface WireTableColumn {
	id: string;
	head?: WireText;
	align?: "start" | "center" | "end";
	truncate?: WireTruncate;
	
	priority?: number;
	grow?: number;
}
export interface WireTableProps {
	cols: readonly WireTableColumn[];
	rows: readonly { id: string; cells: Readonly<Record<string, WireText>> }[];
}
export interface WireTreeNode {
	id: string;
	label: WireText;
	icon?: string;
	open?: boolean;
	children?: readonly WireTreeNode[];
}
export interface WireTreeProps {
	nodes: readonly WireTreeNode[];
}

export interface WireJsonProps {
	
	value: unknown;
	
	open?: number;
}
export interface WireBadgeProps {
	text: string;
}
export interface WireKbdProps {
	keys: readonly string[];
}
export interface WireIconProps {
	name: string;
}
export interface WireSpinnerProps {
	style?: "dots" | "braille" | "starburst" | "orbit";
	label?: WireText;
}
export interface WireShimmerProps {
	text?: string;
	spans?: readonly WireSpan[];
	mode?: "classic" | "kitt";
	palette?: { low?: string; mid?: string; high?: string };
}
export interface WireElapsedProps {
	
	age: number;
	
	stopped?: number;
	format?: "short" | "clock";
}
export interface WireProgressProps {
	
	value: number | null;
	label?: WireText;
}
export interface WireRateProps {
	value: number;
	unit?: string;
}
export interface WireListProps {
	selected?: string | null;
	filter?: string;
	empty?: WireText;
	max?: { lines: number } | number;
	virtual?: boolean;
}
export interface WireItemProps {
	label: WireText;
	detail?: WireText;
	icon?: string;
	hint?: readonly string[];
	disabled?: boolean;
	value?: WireText;
}

export type WireMenuItem =
	| string
	| { header: string }
	| {
			id: string;
			label?: string;
			icon?: string;
			
			keys?: string | readonly string[];
			
			detail?: string;
			
			checked?: boolean;
			
			radio?: string;
			
			disabled?: boolean | string;
			danger?: boolean;
			
			items?: readonly WireMenuItem[];
	  };

export interface WireMenuProps {
	items?: readonly WireMenuItem[];
	
	text?: string;
	icon?: string;
	trigger?: "default" | "quiet" | "primary";
	
	caret?: boolean;
	size?: "sm" | "md";
	variant?: "default" | "dense";
	
	open?: boolean;
	
	active?: string;
	
	align?: "start" | "end";
	
	disabled?: boolean | string;
}

export interface WireButtonsProps {
	variant?: "joined" | "split" | "toolbar";
	
	size?: "sm" | "md";
	
	label?: string;
}
export interface WireTabsProps {
	items: readonly {
		id: string;
		label: WireText;
		
		icon?: string;
		tone?: WireTone;
		
		badge?: string;
		title?: string;
		aria?: string;
		
		close?: string;
	}[];
	active?: string;
	
	variant?: "underline" | "segmented";
}

export interface WireButtonProps {
	
	text?: string;
	
	icon?: string;
	
	keys?: readonly string[];
	variant?: "default" | "primary" | "quiet" | "danger";
	
	size?: "sm" | "md";
	
	on?: boolean;
	
	disabled?: boolean | string;
	
	busy?: boolean;
}
export interface WireEditorDecoration {
	from: number;
	to: number;
	s: string;
	fx?: WireEffect;
	
	atom?: boolean;
	
	richAtom?: RichTextAtom;
	
	plain?: string;
	
	blob?: string;
}
export interface WireEditorProps {
	text?: string;
	
	cursor?: number;
	
	anchor?: number | null;
	decor?: readonly WireEditorDecoration[];
	
	ghost?: string;
	
	placeholder?: WireText;
	prompt?: WireText;
	
	mode?: string;
	
	lang?: string;
	readonly?: boolean;
	
	sendable?: boolean;
	maxLines?: number;
	
	typeahead?: boolean;
	
	hold?: readonly string[];
}
export type WireInputProps = Omit<WireEditorProps, "maxLines">;
export interface WireStatusProps {
	transparent?: boolean;
}
export interface WireSegProps {
	spans?: readonly WireSpan[];
	icon?: string;
	
	priority?: number;
	min?: { w?: WireExtent; h?: WireExtent };
	
	side?: "left" | "right";
}
export type WireOverlayAnchor =
	| "center"
	| "top"
	| "bottom"
	| { node: string; side: "above" | "below" }
	| { caret: string };
export interface WireOverlayProps {
	anchor?: WireOverlayAnchor;
	size?: "sm" | "md" | "lg" | "full";
	modal?: boolean;
	head?: WireText;
	
	meta?: WireText;
	
	end?: string;
}
export interface WireToastProps {
	text: string;
	sub?: string;
	ttl?: number;
	
	action?: WireAction;
	
	label?: string;
}
export interface WireRowsProps {
	
	cols: number;
	
	lines: readonly string[];
}

export interface WirePickerItem {
	id: string;
	label: WireText;
	
	detail?: WireText;
	
	icon?: string;
	mark?: WirePickerMark;
	dot?: WireTone;
	
	mono?: boolean;
	
	facts?: Readonly<Record<string, WireText | number>>;
	badges?: readonly { text: string; tone?: WireTone; title?: string }[];
	
	chips?: readonly { text: string; on?: boolean; auto?: boolean; dot?: string }[];
	tone?: WireTone;
	
	disabled?: string | true;
	
	hits?: readonly (readonly [number, number])[];
	
	node?: "user" | "assistant" | "tool" | "marker";
	depth?: number;
	open?: boolean;
	
	role?: string;
	title?: string;
}

export interface WirePickerMark {
	text: string;
	seed?: string;
	icon?: string;
	
	blob?: string;
}

export interface WirePickerColumn {
	id: string;
	head?: string;
	
	format?: "text" | "num" | "price" | "bar" | "time" | "elapsed" | "dim";
	
	priority?: number;
	
	min?: number;
}

export interface WirePickerScope {
	id: string;
	label: WireText;
	icon?: string;
	mark?: WirePickerMark;
	count?: number;
	
	group?: string;
	disabled?: string | true;
	
	dot?: WireTone;
}

export interface WirePickerAction {
	
	id: string;
	label: string;
	
	keys?: readonly string[];
	primary?: boolean;
	danger?: boolean;
	
	end?: boolean;
	
	on?: boolean;
	
	head?: boolean;
	
	icon?: string;
	disabled?: string | true;
}

export interface WirePickerLevel {
	
	label: string;
	
	icon?: string;
	
	detail?: string;
	
	steps: readonly { id: string; label: string }[];
	
	value: string;
	
	keys?: readonly string[];
	
	disabled?: string | true;
}

export interface WirePickerGroup {
	group: string;
	label: WireText;
	count?: number;
}

export interface WirePickerProps {
	
	title?: string;
	subtitle?: WireText;
	icon?: string;
	
	noun?: string;
	size?: "md" | "lg" | "screen";
	
	modal?: boolean;
	
	anchor?: "composer" | { caret: string; query?: [number, number] };
	
	search?: "head" | "list" | "none" | "bar";
	
	flow?: "down" | "up";
	
	completion?: string;
	
	density?: "regular" | "snug";
	
	layout?: "rows" | "cards" | "timeline" | "tree" | "tiles";
	
	query?: string | null;
	
	cursor?: number;
	placeholder?: string;
	scopes?: readonly WirePickerScope[];
	scope?: string;
	
	scopeStyle?: "column" | "rail";
	tabs?: readonly { id: string; label: WireText; count?: number }[];
	tab?: string;
	columns?: readonly WirePickerColumn[];
	
	items?: readonly WirePickerItem[];
	
	itemsAdd?: readonly WirePickerItem[];
	
	itemsDel?: readonly string[];
	
	order?: readonly (string | WirePickerGroup)[];
	
	hits?: Readonly<Record<string, readonly (readonly [number, number])[]>>;
	selected?: string | null;
	
	current?: readonly string[];
	
	total?: number;
	
	window?: { at: number; size: number };
	
	preview?: "side" | "below" | "none" | "aside";
	actions?: readonly WirePickerAction[];
	
	strip?: {
		label?: WireText;
		items: readonly { id: string; label: WireText; on?: boolean; dot?: string }[];
		selected?: string;
	} | null;
	
	level?: WirePickerLevel | null;
	state?: "ready" | "loading" | "error";
	message?: WireText;
	empty?: WireText;
	confirm?: { text: WireText; act: string; label?: string } | null;
	
	focus?: "list" | "scopes" | "tabs" | "strip" | "preview";
}

export type WirePrefsControl =
	| { k: "switch"; on: boolean }
	| {
			k: "choice";
			value: string;
			options: readonly { value: string; label: string; detail?: string }[];
			style?: "auto" | "segmented" | "menu";
			mono?: boolean;
	  }
	| {
			k: "number";
			value: number;
			min?: number;
			max?: number;
			step?: number;
			unit?: string;
			labels?: Readonly<Record<string, string>>;
	  }
	| { k: "text"; value: string; placeholder?: string; secret?: boolean; mono?: boolean }
	| { k: "keys"; keys: readonly (readonly string[])[] }
	| {
			k: "multi";
			values: readonly string[];
			options: readonly { value: string; label: string; detail?: string }[];
			ordered?: boolean;
	  }
	| { k: "action"; label: string; act: string };

export interface WirePrefsRow {
	
	id: string;
	label: string;
	hint?: string;
	warning?: string;
	
	changed?: boolean;
	
	defaultLabel?: string;
	disabled?: string;
	control: WirePrefsControl;
}

export interface WirePrefsSection {
	id: string;
	title: string;
	
	page?: string;
	rows: readonly WirePrefsRow[];
}

export interface WirePrefsProps {
	title: string;
	pages: readonly {
		id: string;
		label: string;
		icon?: string;
		changed?: number;
		group?: string;
		disabled?: string;
	}[];
	page: string;
	
	lead?: string;
	
	query?: string;
	sections: readonly WirePrefsSection[];
	
	focus?: string | null;
	
	editing?: { row: string; draft?: string; cursor?: number; option?: string } | null;
}

export interface WireToolProps {
	
	name: string;
	
	title: WireText;
	
	target?: WireText;
	
	targetKind?: "command" | "path" | "pattern" | "query" | "text";
	
	lang?: string;
	
	command?: string;
	
	href?: string;
	
	meta?: readonly WireText[];
	
	badges?: readonly { text: string; tone?: WireTone; title?: string }[];
	status: WireCardStatus;
	
	age?: number;
	took?: number;
	
	at?: number;
	
	exit?: number | null;
	
	note?: WireText;
	
	intent?: string;
	
	expired?: boolean;
	
	access?: "read" | "write" | "execute";
	
	frame?: "card" | "inline";
	collapsible?: boolean;
	collapsed?: boolean;
	
	preview?: { lines: number } | { tail: number } | "none" | "children";
	
	tools?: readonly WirePickerAction[];
}

export interface WireChecklistItem {
	id: string;
	text: WireText;
	status: "pending" | "active" | "done" | "dropped" | "blocked";
	
	note?: WireText;
}

export interface WireChecklistPhase {
	id: string;
	title: WireText;
	items: readonly WireChecklistItem[];
	
	collapsed?: boolean;
}

export interface WireChecklistProps {
	phases: readonly WireChecklistPhase[];
	
	mode?: "full" | "hud" | "reminder";
	
	note?: WireText;
}

export interface WireAgentProps {
	
	name: string;
	
	agent?: string;
	
	task?: WireText;
	status: "pending" | "running" | "done" | "failed" | "aborted" | "idle" | "parked";
	model?: string;
	
	thinking?: string;
	
	tool?: { name: string; intent?: WireText; age?: number } | null;
	stats?: {
		tools?: number;
		requests?: number;
		tokens?: number;
		context?: number;
		contextLabel?: string;
		
		done?: number;
		cost?: number;
		age?: number;
		took?: number;
	};
	retry?: { attempt: number; max: number; age: number; delay: number; error?: string } | null;
	
	badges?: readonly { text: string; tone?: WireTone }[];
	
	depth?: number;
	collapsible?: boolean;
	collapsed?: boolean;
	
	open?: boolean;
	
	reveal?: number;
}

export interface WireEffortProps {
	
	level: string;
	
	levels?: readonly string[];
}

export interface WireMeterMark {
	
	at: number;
	tone?: WireTone;
	title?: string;
	icon?: string;
	
	act?: string;
}

export interface WireMeterPart {
	value: number;
	token?: string;
	label?: string;
	
	hatch?: boolean;
}

export interface WireMeterProps {
	
	value: number | null;
	
	style?: "bar" | "ring" | "blocks" | "wave";
	
	peaks?: readonly number[];
	
	steps?: number;
	
	parts?: readonly WireMeterPart[];
	marks?: readonly WireMeterMark[];
	
	thresholds?: { warn?: number; bad?: number };
	
	label?: WireText;
	
	total?: WireText;
	size?: "sm" | "md" | "lg";
}

export interface WireChartMark {
	
	value: number;
	tone?: WireTone;
	
	title?: string;
}

export interface WireChartPoint {
	
	id?: string;
	
	x: number;
	y: number;
	
	size?: number;
	
	label?: string;
	
	group?: string;
	
	tag?: string;
	tone?: WireTone;
	
	title?: string;
}

export interface WireChartProps {
	kind: "heatmap" | "bars" | "spark" | "scatter";
	
	cells?: readonly (readonly (number | null)[])[];
	
	cols?: readonly { at: number; label: string }[];
	
	rows?: readonly string[];
	
	tips?: readonly (readonly (string | null)[])[];
	
	series?: readonly { label?: string; value: number; title?: string; tone?: WireTone }[];
	
	min?: number;
	max?: number;
	
	marks?: readonly WireChartMark[];
	
	token?: string;
	summary?: WireText;
	
	size?: "sm" | "md" | "lg";
	
	points?: readonly WireChartPoint[];
	
	frontier?: "up-left" | "up-right" | "down-left" | "down-right";
	
	xLog?: boolean;
	
	xUnit?: string;
	yUnit?: string;
	
	xLabel?: string;
	yLabel?: string;
	
	selected?: string;
}

export interface WireElProps {
	tag?: string;
	
	class?: string;
	
	text?: string;
	
	attrs?: Readonly<Record<string, string | number | boolean>>;
}

export interface WireShellProps {
	
	presentation: ShellVizPresentation;
	
	inspector?: boolean;
	
	replayEpoch?: number;
	
	liveOrigin?: boolean;
	
	stream?: boolean;
	
	cwd?: string;
	lang?: "bash" | "zsh";
	
	preview?: { lines: number };
	
	steps?: boolean;
	
	focus?: readonly string[];
}

export interface WirePropsByKind {
	col: WireColProps;
	row: WireRowProps;
	card: WireCardProps;
	section: WireSectionProps;
	rule: WireRuleProps;
	spacer: WireSpacerProps;
	text: WireTextProps;
	md: WireMarkdownProps;
	code: WireCodeProps;
	diff: WireDiffProps;
	ansi: WireAnsiProps;
	math: WireMathProps;
	image: WireImageProps;
	media: WireMediaProps;
	web: WireWebProps;
	attachment: WireAttachmentProps;
	kv: WireKvProps;
	table: WireTableProps;
	tree: WireTreeProps;
	json: WireJsonProps;
	badge: WireBadgeProps;
	kbd: WireKbdProps;
	icon: WireIconProps;
	spinner: WireSpinnerProps;
	shimmer: WireShimmerProps;
	elapsed: WireElapsedProps;
	progress: WireProgressProps;
	rate: WireRateProps;
	list: WireListProps;
	item: WireItemProps;
	tabs: WireTabsProps;
	editor: WireEditorProps;
	input: WireInputProps;
	button: WireButtonProps;
	buttons: WireButtonsProps;
	menu: WireMenuProps;
	doc: WireDocProps;
	status: WireStatusProps;
	seg: WireSegProps;
	overlay: WireOverlayProps;
	toast: WireToastProps;
	rows: WireRowsProps;
	picker: WirePickerProps;
	prefs: WirePrefsProps;
	tool: WireToolProps;
	checklist: WireChecklistProps;
	agent: WireAgentProps;
	chart: WireChartProps;
	meter: WireMeterProps;
	effort: WireEffortProps;
	shell: WireShellProps;
	el: WireElProps;
}

export type WireProps<K extends WireKind = WireKind> = [K] extends ["chart"]
	? WireChartProps & Omit<WireCommonProps, "min" | "max">
	: WirePropsByKind[K] & WireCommonProps;

export type WirePropNode = {
	[K in WireKind]: { k: K; p?: WireProps<K>; c?: readonly WirePropNode[]; key?: string };
}[WireKind];

export const WIRE_TEXT_KINDS = ["text", "md", "code", "ansi", "math", "editor", "input", "shimmer", "doc"] as const;

export type WireNode = {
	[K in WireKind]: { id: string; k: K; p?: WireProps<K>; c?: readonly WireNode[] };
}[WireKind];

export const WIRE_REGION_IDS = { main: "main", dock: "dock", layer: "layer" } as const;

export interface WirePicture {
	mime: "image/png" | "image/jpeg";
	data: string;
	w: number;
	h: number;
}
