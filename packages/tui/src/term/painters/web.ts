// 来源：fork 自 oh-my-pi（MIT，见 packages/tui/LICENSE 与 NOTICE.md）的终端 UI 包；声呐改造见 NOTICE.md。
/**
 * `web`: a terminal cannot show a live page, so it names it: `▣ <title>`
 * (else the URL) in `dim`, cut to the width.
 */
import type { WireWebProps } from "../../compat/wire.ts";
import { truncate } from "../../text/width";
import { definePainter } from "../paint";

definePainter("web", (node, cx) => {
	const props = node.props() as WireWebProps;
	return { rows: [truncate(cx.theme.fg("dim", `▣ ${props.title || props.url}`), cx.width)] };
});
