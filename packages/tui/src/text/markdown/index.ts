// 来源：fork 自 oh-my-pi（MIT，见 packages/tui/LICENSE 与 NOTICE.md）的终端 UI 包；声呐改造见 NOTICE.md。
export { EXTENSION_LINK_ID, type ExtensionLinkSpan, takeExtensionLinks } from "./links";
export * from "./look";
export { type MarkdownFrame, type MarkdownOptions, renderMarkdown, renderMarkdownFrame } from "./render";
export {
	endsInsideOpenFence,
	holdPartialTableRow,
	repairOrphanClosingFence,
	speculativeStreamingSource,
} from "./stream";
export { type MarkdownStyles, markdownStyles } from "./styles";
