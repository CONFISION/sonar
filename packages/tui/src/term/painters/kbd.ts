// 来源：fork 自 oh-my-pi（MIT，见 packages/tui/LICENSE 与 NOTICE.md）的终端 UI 包；声呐改造见 NOTICE.md。
/** `kbd`: a key combination (`ctrl+o`), dimmed. */
import type { WireKbdProps } from "../../compat/wire.ts";
import { definePainter, EMPTY_BLOCK } from "../paint";
import { lineBlock } from "./badge";

definePainter("kbd", (node, cx) => {
	const keys = (node.props() as WireKbdProps).keys ?? [];
	if (keys.length === 0) return EMPTY_BLOCK;
	return lineBlock(cx.theme.style("dim", keys.join("+")), cx);
});
