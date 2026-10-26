import type { Theme, ToolRenderers } from "@earendil-works/pi-coding-agent";
import { type Component, Text } from "@earendil-works/pi-tui";

/**
 * How the parent's TUI shows a `subagent_message` call and its receipt. It
 * imports pi-tui, so it stays in the main extension graph; the tool itself is
 * typebox- and pi-tui-free and takes these renderers as options.
 */

/** Characters of the message shown in the call line. */
const PREVIEW_CHARS = 80;

interface MessageCallArgs {
	to?: string;
	message?: string;
	kind?: string;
}

/** Tool arguments arrive untyped while the model streams them; each field is checked before use. */
function isCallArgs(value: unknown): value is MessageCallArgs {
	return value instanceof Object;
}

/** String(x) === x holds exactly for primitive strings. */
function isText(value: unknown): value is string {
	return String(value) === value;
}

function preview(text: string): string {
	const firstLine = text.split("\n", 1)[0] ?? "";

	return firstLine.length > PREVIEW_CHARS || text.includes("\n") ? `${firstLine.slice(0, PREVIEW_CHARS)}…` : firstLine;
}

function reuseText(lastComponent: Component | undefined): Text {
	return lastComponent instanceof Text ? lastComponent : new Text("", 0, 0);
}

function callLine(args: MessageCallArgs, theme: Theme): string {
	const to = isText(args.to) ? args.to : "?";
	const kind = isText(args.kind) ? args.kind : "note";
	const body = isText(args.message) && args.message ? `\n${theme.fg("dim", preview(args.message))}` : "";

	return `▸ ${theme.fg("toolTitle", theme.bold("Message"))} ${theme.fg("accent", theme.bold(to))}${theme.fg("dim", ` · ${kind}`)}${body}`;
}

/** Accepted, queued, dropped: the receipt states of ADR 0006; a refusal arrives as a tool error. */
function receiptColor(text: string): "success" | "warning" | "error" {
	if (text.startsWith("Accepted")) return "success";

	return text.startsWith("Queued") ? "warning" : "error";
}

export const subagentMessageRenderers = {
	renderCall(args, theme, context) {
		const text = reuseText(context.lastComponent);
		text.setText(callLine(isCallArgs(args) ? args : {}, theme));

		return text;
	},
	renderResult(result, _options, theme, context) {
		const text = reuseText(context.lastComponent);
		const first = result.content[0];
		const receipt = first?.type === "text" ? first.text : "";
		text.setText(theme.fg(receiptColor(receipt), receipt));

		return text;
	},
} satisfies ToolRenderers;
