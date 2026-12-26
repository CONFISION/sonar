// 来源：fork 自 oh-my-pi（MIT，见 packages/tui/LICENSE 与 NOTICE.md）的终端 UI 包；声呐改造见 NOTICE.md。
/**
 * `input` input behaviour: the editor's field editing on one line (no rows,
 * no new lines; pasted newlines become spaces). See `./editor`.
 */
import { defineWidget } from "../widgets";
import { fieldWidget } from "./editor";

defineWidget("input", fieldWidget);
