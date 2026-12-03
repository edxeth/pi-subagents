import { agentTag } from "../agents/agent-tag.ts";
import type { AgentToolResult, ExtensionAPI, Theme, ToolRenderers } from "@earendil-works/pi-coding-agent";
import { type Component, Text } from "@earendil-works/pi-tui";
import { type Static, Type } from "typebox";
import { Value } from "typebox/value";
import { plainReceiptState } from "../runtime/receipt-state.ts";
import { formatMessageBody, messageNoun } from "./message-renderers.ts";
import { SUBAGENT_MESSAGE_TOOL_NAME } from "./tool-names.ts";

const SENT_MESSAGE_ICON = "\u{1F4E8}";

const QUEUED_ICON = "◔";

type RenderContext = Parameters<NonNullable<ToolRenderers["renderCall"]>>[2];

interface MessageCallArgs {
	to?: string;
	message?: string;
	kind?: string;
	reply_to?: string;
}

const RECEIPT_DETAILS_SCHEMA = Type.Object({
	verdict: Type.Optional(Type.String()),
	messageId: Type.Optional(Type.String()),
	to: Type.Optional(Type.String()),
	agent: Type.Optional(Type.String()),
	state: Type.Optional(Type.String()),
	reason: Type.Optional(Type.String()),
});

type ReceiptDetails = Static<typeof RECEIPT_DETAILS_SCHEMA>;

function isCallArgs(value: unknown): value is MessageCallArgs {
	return value instanceof Object;
}

function isText(value: unknown): value is string {
	return String(value) === value;
}

interface ResolvedRecipient {
	name: string;
	agent: string | undefined;
}

interface MessageRowState {
	recipient?: ResolvedRecipient;
}

function reuseText(lastComponent: Component | undefined) {
	return lastComponent instanceof Text ? lastComponent : new Text("", 0, 0);
}

// WARNING: Pi draws the call before its result renderer runs, so the header reads the resolved receiver at draw time.
class MessageCallHeader implements Component {
	private readonly text = new Text("", 0, 0);
	draw: () => string;

	constructor(draw: () => string) {
		this.draw = draw;
	}

	render(width: number) {
		this.text.setText(this.draw());

		return this.text.render(width);
	}

	invalidate() {
		this.text.invalidate();
	}
}

function rowState(context: RenderContext) {
	const state: MessageRowState | undefined = context.state instanceof Object ? context.state : undefined;

	return state;
}

function recipientText(args: MessageCallArgs, theme: Theme, recipient: ResolvedRecipient | undefined) {
	const name = recipient?.name ?? (isText(args.to) ? args.to : "?");
	const badge = recipient?.agent ? theme.fg("muted", ` ${agentTag(recipient.agent)}`) : "";

	return `${theme.fg("accent", theme.bold(name))}${badge}`;
}

function callText(args: MessageCallArgs, theme: Theme, context: RenderContext) {
	const to = recipientText(args, theme, context.isError ? undefined : rowState(context)?.recipient);
	const kind = isText(args.kind) ? args.kind : "note";
	const replyTo = isText(args.reply_to) && args.reply_to ? args.reply_to : undefined;
	const title = `${messageNoun(kind, replyTo)} ${context.isError ? "not sent" : "sent"} to`;
	const header = `${SENT_MESSAGE_ICON} ${theme.fg("toolTitle", theme.bold(title))} ${to}`;
	const body = isText(args.message) ? formatMessageBody(args.message, context, theme) : [];

	return [header, ...body].join("\n");
}

function textBetween(text: string, prefix: string, suffix: string) {
	if (text.length < prefix.length + suffix.length || !text.startsWith(prefix) || !text.endsWith(suffix))
		return undefined;

	return text.slice(prefix.length, text.length - suffix.length);
}

function receiptDetail(receipt: ReceiptDetails, text: string) {
	const { verdict, to, messageId } = receipt;

	if (verdict === "accepted") {
		return (
			receipt.state ??
			(to && messageId ? textBetween(text, `Accepted by ${to} (`, `). Message id: ${messageId}.`) : undefined)
		);
	}

	return receipt.reason ?? (to ? textBetween(text, `Dropped by ${to}: `, ".") : undefined);
}

function receiptText(result: AgentToolResult<unknown>, theme: Theme, isError: boolean) {
	const first = result.content[0];
	const text = first?.type === "text" ? first.text : "";

	if (isError) return theme.fg("error", `✗ ${text}`);
	const receipt: ReceiptDetails = Value.Check(RECEIPT_DETAILS_SCHEMA, result.details) ? result.details : {};

	if (receipt.verdict === "accepted") {
		const state = receiptDetail(receipt, text);

		if (state === undefined) return theme.fg("success", text ? `✓ ${text}` : "✓ Delivered");

		return theme.fg("success", "✓ Delivered") + theme.fg("dim", ` · ${plainReceiptState(state)}`);
	}

	if (receipt.verdict === "queued") return theme.fg("warning", `${QUEUED_ICON} Queued: no receipt yet`);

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
		const draw = () => callText(isCallArgs(args) ? args : {}, theme, context);

		if (context.lastComponent instanceof MessageCallHeader) {
			context.lastComponent.draw = draw;

			return context.lastComponent;
		}

		return new MessageCallHeader(draw);
	},
	renderResult(result, _options, theme, context) {
		const state = rowState(context);

		if (state && !context.isError && Value.Check(RECEIPT_DETAILS_SCHEMA, result.details) && result.details.to)
			state.recipient = { name: result.details.to, agent: result.details.agent || undefined };

		const text = reuseText(context.lastComponent);
		text.setText(`\n${receiptText(result, theme, context.isError)}`);

		return text;
	},
} satisfies ToolRenderers;

export function registerSubagentMessageToolRenderer(pi: Pick<ExtensionAPI, "registerToolRenderer">) {
	pi.registerToolRenderer((toolName, next) =>
		toolName === SUBAGENT_MESSAGE_TOOL_NAME ? subagentMessageRenderers : next(),
	);
}
