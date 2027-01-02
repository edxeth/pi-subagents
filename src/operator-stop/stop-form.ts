import type { Theme as PiTheme } from "@earendil-works/pi-coding-agent";
import { type Editor, Key, matchesKey } from "@earendil-works/pi-tui";
import { editorTakesKey } from "../keybindings/editor-key-use.ts";
import { cutToCells } from "../text/cell-fit.ts";
import { fitLine } from "../text/overlay-rows.ts";
import { multilinePlain } from "../text/plain-text.ts";
import type { OperatorStop } from "../types.ts";
import { noteEditorRows } from "./note-editor.ts";

type Theme = Pick<PiTheme, "fg" | "bg" | "bold">;

// WARNING: the one form behind /jobs, /subagents and the panels' [x]. "note-and-wake" asks for both; "note" is for a child the parent waits on, which goes on with the result whatever the operator chooses; "confirm" is for a job of an older build that honors neither.
export type StopAsks = "note-and-wake" | "note" | "confirm";

export interface StopForm {
	editor: Editor;
	wake: boolean;
}

const NOTE_PLACEHOLDER = "note for the agent";

function segmented(options: readonly string[], active: number, theme: Theme) {
	return options
		.map((option, index) =>
			index === active ? theme.bg("selectedBg", theme.fg("text", ` ${option} `)) : theme.fg("muted", ` ${option} `),
		)
		.join(" ");
}

export function stopFormLines(name: string, asks: StopAsks, form: StopForm, width: number, theme: Theme) {
	const title = ` ${theme.fg("warning", "Stop ")}${theme.bold(theme.fg("text", cutToCells(name, width - 8)))}`;
	const lines = ["", title];

	if (asks !== "confirm") lines.push(...noteEditorRows(form.editor, NOTE_PLACEHOLDER, width, theme));

	if (asks === "note-and-wake") lines.push(` ${segmented(["Wake the agent", "Don't wake"], form.wake ? 0 : 1, theme)}`);
	else if (asks === "note") lines.push(` ${theme.fg("dim", "The agent waits for this result and goes on.")}`);

	return lines.map((line) => fitLine(line, width));
}

export function stopFormHints(asks: StopAsks) {
	return [
		{ key: "Enter", action: "stop" },
		...(asks === "note-and-wake" ? [{ key: "Tab", action: "toggle" }] : []),
		{ key: "Esc", action: "cancel" },
	];
}

// WARNING: undefined for a key the form does not use, so a configured key that closes the view still works.
export function stopFormKeyAction(asks: StopAsks, data: string) {
	if (matchesKey(data, Key.escape)) return "cancel";

	if (asks === "note-and-wake" && matchesKey(data, Key.tab)) return "wake";

	if (matchesKey(data, Key.enter)) return "submit";

	return asks !== "confirm" && editorTakesKey(data) ? "edit" : undefined;
}

export function stopReason({ editor, wake }: StopForm) {
	const note = multilinePlain(editor.getExpandedText()).trim();
	const reason: OperatorStop = { by: "operator", wake };

	if (note !== "") reason.note = note;

	return reason;
}
