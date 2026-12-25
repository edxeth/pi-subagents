import { agentTag } from "../../agents/agent-tag.ts";
import type { ExtensionAPI, Theme, ToolRenderers } from "@earendil-works/pi-coding-agent";
import { type Component, Text } from "@earendil-works/pi-tui";
import { type Static, Type } from "typebox";
import { Value } from "typebox/value";
import { plainReceiptState, readReceiptState } from "../receipt-state.ts";
import { inlinePlain, multilinePlain } from "../../text/jobs-plain-text.ts";
import type { SendReceipt } from "../message-sender.ts";
import { formatMessageBody, reuseText } from "./message-box.ts";
import { DEFAULT_MESSAGE_KIND, messageNoun } from "./message-kinds.ts";
import { isText } from "./subagent-message.ts";
import { SUBAGENT_MESSAGE_TOOL_NAME } from "../../tools/tool-names.ts";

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

interface ResolvedRecipient {
	name: string;
	agent: string | undefined;
}

interface MessageRowState {
	recipient?: ResolvedRecipient;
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
	const name = inlinePlain(recipient?.name ?? (isText(args.to) ? args.to : "?"));
	const badge = recipient?.agent ? theme.fg("muted", ` ${inlinePlain(agentTag(recipient.agent))}`) : "";

	return `${theme.fg("accent", theme.bold(name))}${badge}`;
}

function callText(args: MessageCallArgs, theme: Theme, context: RenderContext) {
	const to = recipientText(args, theme, context.isError ? undefined : rowState(context)?.recipient);
	const kind = isText(args.kind) ? args.kind : DEFAULT_MESSAGE_KIND;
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

// WARNING: receipts saved before they had a state and a reason field carry both only in their text.
function savedState({ to, messageId }: ReceiptDetails, text: string) {
	return to && messageId ? textBetween(text, `Accepted by ${to} (`, `). Message id: ${messageId}.`) : undefined;
}

function savedReason({ to }: ReceiptDetails, text: string) {
	return to ? textBetween(text, `Dropped by ${to}: `, ".") : undefined;
}

// WARNING: a move's verdict is painted apart from delivery: only a move receipt makes a row read moved (review F5).
function moveLine(state: string, theme: Theme) {
	const { kind } = readReceiptState(state);

	if (kind !== "moving" && kind !== "moved" && kind !== "not-moved" && kind !== "unconfirmed") return undefined;
	const detail = theme.fg("dim", ` · ${plainReceiptState(state)}`);

	if (kind === "moved") return theme.fg("success", "✓ Moved") + detail;

	if (kind === "not-moved") return theme.fg("warning", "✗ Not moved") + detail;

	return theme.fg("warning", "? Not confirmed") + detail;
}

// WARNING: every field drawn here can hold another agent's text: it passes the operator-safe boundary before the row is composed (review F4).
type ReceiptRow = (receipt: ReceiptDetails, text: string, theme: Theme) => string;

const refusedRow: ReceiptRow = (_receipt, text, theme) => theme.fg("error", `✗ ${text}`);

const writtenRow: ReceiptRow = (_receipt, text, theme) => theme.fg("dim", text);

const acceptedRow: ReceiptRow = (receipt, text, theme) => {
	const state = receipt.state ?? savedState(receipt, text);

	if (state === undefined) return theme.fg("success", text ? `✓ ${text}` : "✓ Delivered");

	return (
		moveLine(state, theme) ?? theme.fg("success", "✓ Delivered") + theme.fg("dim", ` · ${plainReceiptState(state)}`)
	);
};

const droppedRow: ReceiptRow = (receipt, text, theme) => {
	const reason = receipt.reason ?? savedReason(receipt, text);

	return theme.fg("error", reason ? `✗ Dropped: ${inlinePlain(reason)}` : `✗ ${text}`);
};

const RECEIPT_ROWS: Record<SendReceipt["verdict"] | "needs-input" | "refused", ReceiptRow> = {
	accepted: acceptedRow,
	queued: (_receipt, _text, theme) => theme.fg("warning", `${QUEUED_ICON} Queued: no receipt yet`),
	dropped: droppedRow,
	declined: writtenRow,
	"needs-input": (_receipt, _text, theme) =>
		theme.fg("warning", `${QUEUED_ICON} Needs input: the run ends until the parent answers`),
	refused: refusedRow,
};

function isRowVerdict(verdict: string): verdict is keyof typeof RECEIPT_ROWS {
	return Object.hasOwn(RECEIPT_ROWS, verdict);
}

function receiptRow(verdict: string | undefined) {
	return verdict !== undefined && isRowVerdict(verdict) ? RECEIPT_ROWS[verdict] : writtenRow;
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
		const receipt: ReceiptDetails = Value.Check(RECEIPT_DETAILS_SCHEMA, result.details) ? result.details : {};
		const state = rowState(context);

		if (state && !context.isError && receipt.to)
			state.recipient = { name: receipt.to, agent: receipt.agent || undefined };

		const first = result.content[0];
		const written = multilinePlain(first?.type === "text" ? first.text : "");
		const row = context.isError ? refusedRow : receiptRow(receipt.verdict);
		const text = reuseText(context.lastComponent);
		text.setText(`\n${row(receipt, written, theme)}`);

		return text;
	},
} satisfies ToolRenderers;

export function registerSubagentMessageToolRenderer(pi: Pick<ExtensionAPI, "registerToolRenderer">) {
	pi.registerToolRenderer((toolName, next) =>
		toolName === SUBAGENT_MESSAGE_TOOL_NAME ? subagentMessageRenderers : next(),
	);
}
