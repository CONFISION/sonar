// 来源：fork 自 oh-my-pi（MIT，见 packages/tui/LICENSE 与 NOTICE.md）的终端 UI 包；声呐改造见 NOTICE.md。
/** `rate`: a throughput (`42.3 tok/s`): the value, then its unit per second. */
import type { WireRateProps, WireTone } from "../../compat/wire.ts";
import { definePainter } from "../paint";
import { lineBlock } from "./badge";

/** A rate value with at most one decimal (none from 100 up). */
export function formatRate(value: number): string {
	if (!Number.isFinite(value)) return "–";
	return Math.abs(value) >= 100 ? String(Math.round(value)) : String(Math.round(value * 10) / 10);
}

definePainter("rate", (node, cx) => {
	const props = node.props() as WireRateProps & { tone?: WireTone };
	const unit = props.unit ? ` ${props.unit}/s` : "/s";
	return lineBlock(cx.theme.style(props.tone ?? "muted", `${formatRate(props.value)}${unit}`), cx);
});
