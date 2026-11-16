import type { AgentToolResult, ExtensionAPI, Theme, ToolRenderers } from "@earendil-works/pi-coding-agent";
import { type Component, Text } from "@earendil-works/pi-tui";
import { type Static, Type } from "typebox";
import { Value } from "typebox/value";
import { plainReceiptState } from "../runtime/receipt-state.ts";
import { formatMessageBody, messageNoun } from "./message-renderers.ts";
import { SUBAGENT_MESSAGE_TOOL_NAME } from "./tool-names.ts";

/**
 * How the TUI shows a `subagent_message` call and its receipt: what was sent
 * to whom, the message itself, and one status line. The model reads the
 * receipt text unchanged; the screen leaves out the message id and the
 * receiver's name the header already shows. It imports pi-tui, so it stays in
 * the main extension graph, which draws the tool through a renderer resolver:
 * the top-level session's tool and a child's (registered by the child graph,
 * which loads no pi-tui) alike, whenever the session loads this extension.
 */

/** The icon of a sent tree message; a received one has its own (`message-renderers.ts`). */
const SENT_MESSAGE_ICON = "\u{1F4E8}";

/** The status icon of a message no receiver took yet. */
const QUEUED_ICON = "◔";

/** The render context Pi hands a tool's call renderer. */
type RenderContext = Parameters<NonNullable<ToolRenderers["renderCall"]>>[2];

interface MessageCallArgs {
	to?: string;
	message?: string;
	kind?: string;
	reply_to?: string;
}

/** The receipt fields of the tool's details (`SendReceipt`); results arrive as untyped wire values. */
const RECEIPT_DETAILS_SCHEMA = Type.Object({
	verdict: Type.Optional(Type.String()),
	messageId: Type.Optional(Type.String()),
	to: Type.Optional(Type.String()),
	state: Type.Optional(Type.String()),
	reason: Type.Optional(Type.String()),
});

type ReceiptDetails = Static<typeof RECEIPT_DETAILS_SCHEMA>;

/** Tool arguments arrive untyped while the model streams them; each field is checked before use. */
function isCallArgs(value: unknown): value is MessageCallArgs {
	return value instanceof Object;
}

/** String(x) === x holds exactly for primitive strings. */
function isText(value: unknown): value is string {
	return String(value) === value;
}

function reuseText(lastComponent: Component | undefined): Text {
	return lastComponent instanceof Text ? lastComponent : new Text("", 0, 0);
}

/** The header and the message; a call the tool refused was not sent. */
function callText(args: MessageCallArgs, theme: Theme, context: RenderContext): string {
	const to = isText(args.to) ? args.to : "?";
	const kind = isText(args.kind) ? args.kind : "note";
	const replyTo = isText(args.reply_to) && args.reply_to ? args.reply_to : undefined;
	const title = `${messageNoun(kind, replyTo)} ${context.isError ? "not sent" : "sent"} to`;
	const header = `${SENT_MESSAGE_ICON} ${theme.fg("toolTitle", theme.bold(title))} ${theme.fg("accent", theme.bold(to))}`;
	const body = isText(args.message) ? formatMessageBody(args.message, context, theme) : [];

	return [header, ...body].join("\n");
}

/** The text between a known prefix and suffix, or undefined when `text` does not have both. */
function textBetween(text: string, prefix: string, suffix: string): string | undefined {
	if (text.length < prefix.length + suffix.length || !text.startsWith(prefix) || !text.endsWith(suffix))
		return undefined;

	return text.slice(prefix.length, text.length - suffix.length);
}

/**
 * The receiver's state of an accepted receipt, or its reason of a dropped one.
 * A receipt saved before these had their own fields (the state before 29
 * October 2026, the reason before this view) names them only in its text,
 * which `message-sender.ts` has always written as
 * `Accepted by <to> (<state>). Message id: <id>.` and `Dropped by <to>: <reason>.`.
 */
function receiptDetail(receipt: ReceiptDetails, text: string): string | undefined {
	const { verdict, to, messageId } = receipt;

	if (verdict === "accepted") {
		return (
			receipt.state ??
			(to && messageId ? textBetween(text, `Accepted by ${to} (`, `). Message id: ${messageId}.`) : undefined)
		);
	}

	return receipt.reason ?? (to ? textBetween(text, `Dropped by ${to}: `, ".") : undefined);
}

/** Delivered, queued or dropped (the receipt states of ADR 0006); a refusal arrives as a tool error. */
function receiptText(result: AgentToolResult<unknown>, theme: Theme, isError: boolean): string {
	const first = result.content[0];
	const text = first?.type === "text" ? first.text : "";

	if (isError) return theme.fg("error", `✗ ${text}`);
	const receipt: ReceiptDetails = Value.Check(RECEIPT_DETAILS_SCHEMA, result.details) ? result.details : {};

	if (receipt.verdict === "accepted") {
		const state = receiptDetail(receipt, text);

		// A receipt this view cannot read keeps its own words.
		if (state === undefined) return theme.fg("success", text ? `✓ ${text}` : "✓ Delivered");

		return theme.fg("success", "✓ Delivered") + theme.fg("dim", ` · ${plainReceiptState(state)}`);
	}

	if (receipt.verdict === "queued") return theme.fg("warning", `${QUEUED_ICON} Queued: no receipt yet`);

	// A child's question that its parent cannot answer while the child runs ends the child's run (`child-question.ts`).
	if (receipt.verdict === "needs-input")
		return theme.fg("warning", `${QUEUED_ICON} Needs input: the run ends until the parent answers`);

	if (receipt.verdict === "refused") return theme.fg("error", `✗ ${text}`);

	if (receipt.verdict === "dropped") {
		const reason = receiptDetail(receipt, text);

		return theme.fg("error", reason ? `✗ Dropped: ${reason}` : `✗ ${text}`);
	}

	return theme.fg("dim", text);
}

export const subagentMessageRenderers = {
	renderCall(args, theme, context) {
		const text = reuseText(context.lastComponent);
		text.setText(callText(isCallArgs(args) ? args : {}, theme, context));

		return text;
	},
	renderResult(result, _options, theme, context) {
		const text = reuseText(context.lastComponent);
		text.setText(`\n${receiptText(result, theme, context.isError)}`);

		return text;
	},
} satisfies ToolRenderers;

/** Draw `subagent_message` calls with these renderers in this session, whichever extension graph registered the tool. */
export function registerSubagentMessageToolRenderer(pi: Pick<ExtensionAPI, "registerToolRenderer">): void {
	pi.registerToolRenderer((toolName, next) =>
		toolName === SUBAGENT_MESSAGE_TOOL_NAME ? subagentMessageRenderers : next(),
	);
}
