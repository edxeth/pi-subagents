import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { MessageKind } from "../session/inbox.ts";
import {
	awaitInterruptAck,
	deliveredWithoutStopText,
	interruptAckText,
	unreadInterruptHint,
} from "../runtime/interrupt-ack.ts";
import { isInterruptingState } from "../runtime/receipt-state.ts";
import { type BackgroundAck, backgroundResult } from "../runtime/background-ack.ts";
import type { MessageAddress } from "../runtime/message-family.ts";
import { inFlightRefusal } from "../runtime/in-flight-letters.ts";
import { type CheckedLetter, publishLetterSender, withdrawLetterSender } from "../runtime/letter-sender-bridge.ts";
import { outgoingMessageRefusal, type SendReceipt, sendLetter } from "../runtime/message-sender.ts";
import type { MessageRule } from "../agents/message-rule-syntax.ts";
import { groupHint, groupKindRefusal, isGroupAddress } from "../runtime/group-address.ts";
import type { DeliverableAddress, GroupRecipients } from "../runtime/tree-send.ts";
import { describeMessageReach, sendingRuleRefusal } from "../runtime/message-rules.ts";
import type { SendLedger } from "../runtime/message-send-ledger.ts";
import { lazyTypeboxSchemas } from "./optional-dependency.ts";
import { SUBAGENT_MESSAGE_TOOL_NAME, SUBAGENT_TOOL_EXPOSURE } from "./tool-names.ts";
import type { AskParent } from "./child-question.ts";

export interface SubagentMessageToolOptions {
	resolveAddress(to: string, ctx: ExtensionContext, kind: MessageKind): MessageAddress;
	resolveGroup(to: string, ctx: ExtensionContext): GroupRecipients | undefined;
	groups: readonly string[];
	ownInbox(ctx: ExtensionContext): string;
	self: string;
	sender: { name: string; agent: string };
	messageTo: MessageRule;
	launchesChildren: boolean;
	reachesParent: boolean;
	ledger: SendLedger;
	askParent?: AskParent;
}

const PARAMETER_DESCRIPTIONS = {
	to: 'Whom to message, from the reach in this description: "parent", "root", a member id, a tree path such as "root/auth-scout", a name when it is unique in the tree, or a group address this description names.',
	message: "Plain text. Send paths, commits, line ranges and the decision, not transcripts.",
	kind: "note (default): read at the receiver's next step; does not wake an idle receiver, except your parent: a note to your parent starts its turn; a reply to your child's open question (reply_to its id) starts the child's turn as a request does. After the operator stopped the receiver with Escape, no message starts a turn until someone types there; the receipt says so. request: wakes an idle receiver to act, and ends a child's wait for an answer. question: only from a child to its own parent, when you cannot finish without the answer; one open question at a time. When your parent cannot answer while you run, a question ends your run at once as needs input, and your parent can resume you with the answer. interrupt: only to your own child, when it must read this before its current call ends (a stuck or wrong command): it stops the child's running call, not the child, and the child goes on with your message; the call waits up to 10 s for the child to confirm. background: only to your own child, when its one running bash call takes long and the child should go on: the command keeps running as a job in the child, which gets its exit message later; the call waits up to 10 s for the child to confirm.",
	reply_to: "The id of the message this one answers.",
};

const KINDS: readonly MessageKind[] = ["note", "request", "question", "interrupt", "background"];

const messageSchemas = lazyTypeboxSchemas((Type) => ({
	params: Type.Object({
		to: Type.String({ description: PARAMETER_DESCRIPTIONS.to }),
		message: Type.String({ description: PARAMETER_DESCRIPTIONS.message }),
		kind: Type.Optional(
			Type.Union(
				[
					Type.Literal("note"),
					Type.Literal("request"),
					Type.Literal("question"),
					Type.Literal("interrupt"),
					Type.Literal("background"),
				],
				{ description: PARAMETER_DESCRIPTIONS.kind },
			),
		),
		reply_to: Type.Optional(Type.String({ description: PARAMETER_DESCRIPTIONS.reply_to })),
	}),
}));

function buildParams() {
	const typebox = messageSchemas();

	if (typebox) return typebox.schemas.params;

	return {
		type: "object",
		properties: {
			to: { type: "string", description: PARAMETER_DESCRIPTIONS.to },
			message: { type: "string", description: PARAMETER_DESCRIPTIONS.message },
			kind: { type: "string", enum: [...KINDS], description: PARAMETER_DESCRIPTIONS.kind },
			reply_to: { type: "string", description: PARAMETER_DESCRIPTIONS.reply_to },
		},
		required: ["to", "message"],
		additionalProperties: false,
	};
}

const BACK_AND_FORTH =
	" For a back-and-forth with a background child that can ask you, brief it to ask each step with kind question and wait with subagent_wait_answer; answer with reply_to. A resume per turn restarts it.";

const USE_FOR_ANY_RECEIVER =
	"Use it only when the receiver must act before you finish: a change it depends on, a decision you need, or new direction for a child. " +
	"Your final report stays the main way to report results. ";

const USE_FOR_CHILD =
	"Your final report reaches your parent in full, so findings, results and status go there, not in messages. " +
	"Message your parent only when it must act before you finish (kind request, such as stopping edits to files you work on) or when you cannot go on without its answer (kind question). " +
	"Message another member only with a change it depends on, a decision you need, or new direction for a child. ";

const CHILD_PROMPT_SNIPPET =
	"Message your parent only when it must act before you finish, or ask it when you cannot go on without its answer.";

const PROMPT_SNIPPET = "Send a short note or request to a running subagent.";

function subagentMessageDescription(
	self: string,
	reach: string,
	groups: readonly string[],
	launchesChildren: boolean,
	reachesParent: boolean,
) {
	const hint = groupHint(groups);

	return (
		`Send a short message to another agent in your subagent tree. You are ${self}. You can reach: ${reach}. ` +
		(hint ? `${hint} ` : "") +
		(reachesParent ? USE_FOR_CHILD : USE_FOR_ANY_RECEIVER) +
		"Send paths, commits, line ranges and the decision; put anything longer in a file and send its path. " +
		"No progress updates, acknowledgements or thanks." +
		(launchesChildren ? BACK_AND_FORTH : "")
	);
}

function isText(value: unknown): value is string {
	return String(value) === value;
}

function readKind(value: string) {
	return KINDS.find((kind) => kind === value);
}

interface MessageInput {
	to: string;
	body: string;
	kind: MessageKind;
	replyTo: string | undefined;
}

function invalidInput() {
	return new Error(`subagent_message needs string to and message, and kind one of ${KINDS.join(", ")}.`);
}

async function interruptResult(
	recipient: { label: string; inbox: string },
	receipt: Awaited<ReturnType<typeof sendLetter>>,
	signal: AbortSignal | undefined,
) {
	if (receipt.verdict === "dropped") return receipt.text + unreadInterruptHint(receipt.reason);

	if (receipt.verdict !== "accepted") return receipt.text;

	if (!isInterruptingState(receipt.state)) return deliveredWithoutStopText(receipt.text);

	return interruptAckText(
		recipient.label,
		receipt.messageId,
		await awaitInterruptAck(recipient.inbox, receipt.messageId, { signal }),
	);
}

type LetterInput = { body: string; kind: MessageKind; replyTo: string | undefined };

function addressRefusal(
	options: SubagentMessageToolOptions,
	ctx: ExtensionContext,
	input: LetterInput,
	address: DeliverableAddress,
) {
	const refusal =
		sendingRuleRefusal(options.messageTo, address.recipient.label, address.rules) ??
		outgoingMessageRefusal(input, address.relation) ??
		inFlightRefusal(address.recipient, address.relation, input, options.ownInbox(ctx));

	if (refusal) {
		options.ledger.record(address.member, { kind: input.kind, body: input.body, id: undefined, verdict: "refused" });
	}

	return refusal;
}

function checkedAddress(
	options: SubagentMessageToolOptions,
	ctx: ExtensionContext,
	input: LetterInput & { to: string },
) {
	const address = options.resolveAddress(input.to, ctx, input.kind);

	if (address.refusal !== undefined) throw new Error(address.refusal);
	const refusal = addressRefusal(options, ctx, input, address);

	if (refusal) throw new Error(refusal);

	return address;
}

function senderOf(options: SubagentMessageToolOptions, ctx: ExtensionContext) {
	return { inbox: options.ownInbox(ctx), name: options.sender.name, agent: options.sender.agent, cwd: ctx.cwd };
}

async function deliver(
	options: SubagentMessageToolOptions,
	ctx: ExtensionContext,
	input: Omit<CheckedLetter, "to" | "kind"> & LetterInput,
	address: DeliverableAddress,
	signal: AbortSignal | undefined,
) {
	const receipt = await sendLetter(
		address.recipient,
		senderOf(options, ctx),
		{ kind: input.kind, body: input.body, replyTo: input.replyTo, origin: input.origin, target: input.target },
		{ signal },
	);

	options.ledger.record(address.member, {
		kind: input.kind,
		body: input.body,
		id: receipt.messageId,
		verdict: receipt.verdict,
	});

	return receipt;
}

async function sendChecked(
	options: SubagentMessageToolOptions,
	ctx: ExtensionContext,
	input: CheckedLetter & { replyTo: string | undefined },
	signal: AbortSignal | undefined,
) {
	const address = checkedAddress(options, ctx, input);

	return { address, receipt: await deliver(options, ctx, input, address, signal) };
}

function groupLine(address: DeliverableAddress, text: string) {
	return `- ${address.recipient.label} (id ${address.member.id}): ${text}`;
}

function failureText(reason: string, possiblyWritten: boolean) {
	return possiblyWritten
		? `Failed: ${reason}. The letter may already have been written; check with the receiver before you send it again.`
		: `Failed before writing: ${reason}. Nothing was written.`;
}

interface GroupOutcome {
	verdict: SendReceipt["verdict"] | "refused" | "failed";
	text: string;
	messageId?: string;
	state?: string;
	reason?: string;
	possiblyWritten?: boolean;
}

async function sendToMember(
	options: SubagentMessageToolOptions,
	ctx: ExtensionContext,
	input: MessageInput,
	address: DeliverableAddress,
	signal: AbortSignal | undefined,
) {
	let writing = false;
	let outcome: GroupOutcome;

	try {
		const refusal = addressRefusal(options, ctx, input, address);

		if (refusal) {
			outcome = { verdict: "refused", text: refusal };
		} else {
			writing = true;
			outcome = await deliver(options, ctx, input, address, signal);
		}
	} catch (error) {
		const reason = error instanceof Error ? error.message : String(error);

		outcome = { verdict: "failed", text: failureText(reason, writing), possiblyWritten: writing };
	}

	return outcome;
}

async function sendToGroup(
	options: SubagentMessageToolOptions,
	ctx: ExtensionContext,
	input: MessageInput & { replySupplied: boolean },
	recipients: GroupRecipients,
	signal: AbortSignal | undefined,
) {
	if (recipients.refusal !== undefined) throw new Error(recipients.refusal);
	const kindRefusal = groupKindRefusal(input.to, input.kind, input.replySupplied);

	if (kindRefusal) throw new Error(kindRefusal);

	const outcomes = await Promise.all(
		recipients.addresses.map(async (address) => ({
			address,
			receipt: await sendToMember(options, ctx, input, address, signal),
		})),
	);

	const count = outcomes.length;
	const header = `"${input.to.trim()}" matched ${count} running member${count === 1 ? "" : "s"} you can reach; one message each:`;

	return {
		content: [
			{
				type: "text" as const,
				text: [header, ...outcomes.map(({ address, receipt }) => groupLine(address, receipt.text))].join("\n"),
			},
		],
		details: {
			to: input.to.trim(),
			kind: input.kind,
			receipts: outcomes.map(({ address, receipt }) => ({
				verdict: receipt.verdict,
				messageId: receipt.messageId,
				text: receipt.text,
				state: receipt.state,
				reason: receipt.reason,
				possiblyWritten: receipt.possiblyWritten,
				to: address.recipient.label,
				id: address.member.id,
				agent: address.relation === "parent" ? undefined : address.member.agent,
			})),
		},
	};
}

export function registerSubagentMessageTool(pi: ExtensionAPI, options: SubagentMessageToolOptions) {
	const owner = Symbol(SUBAGENT_MESSAGE_TOOL_NAME);

	publishLetterSender(owner, (ctx, letter, signal) =>
		sendChecked(options, ctx, { ...letter, replyTo: undefined }, signal),
	);
	pi.on("session_shutdown", () => withdrawLetterSender(owner));
	pi.registerTool({
		name: SUBAGENT_MESSAGE_TOOL_NAME,
		label: "Subagent Message",
		exposure: SUBAGENT_TOOL_EXPOSURE,
		description: subagentMessageDescription(
			options.self,
			describeMessageReach(options.messageTo),
			options.groups,
			options.launchesChildren,
			options.reachesParent,
		),
		promptSnippet: options.reachesParent ? CHILD_PROMPT_SNIPPET : PROMPT_SNIPPET,
		parameters: buildParams(),
		async execute(_toolCallId, params, signal, _onUpdate, ctx) {
			const { to, message, kind: rawKind, reply_to: replyTo } = params;
			const kind = rawKind === undefined ? "note" : isText(rawKind) ? readKind(rawKind) : undefined;

			if (!isText(to) || !isText(message) || !kind || (replyTo !== undefined && !isText(replyTo))) throw invalidInput();
			const input: MessageInput = { to, body: message, kind, replyTo: replyTo || undefined };

			const group = isGroupAddress(input.to) ? options.resolveGroup(input.to, ctx) : undefined;

			if (group) return sendToGroup(options, ctx, { ...input, replySupplied: replyTo !== undefined }, group, signal);

			if (input.kind === "question") {
				const address = checkedAddress(options, ctx, input);

				if (!options.askParent) throw new Error("Refused: this session has no parent to ask.");

				return options.askParent(
					{
						recipient: address.recipient,
						sender: senderOf(options, ctx),
						body: input.body,
						replyTo: input.replyTo,
						log: (entry) => options.ledger.record(address.member, { kind: input.kind, body: input.body, ...entry }),
					},
					signal,
					ctx,
				);
			}

			const { address, receipt } = await sendChecked(options, ctx, { ...input, kind: input.kind }, signal);

			const ack: BackgroundAck =
				input.kind === "interrupt"
					? { text: await interruptResult(address.recipient, receipt, signal) }
					: input.kind === "background"
						? await backgroundResult(address.recipient, receipt, input.body, { signal })
						: { text: receipt.text };

			const final = { ...receipt };

			// WARNING: the move's verdict replaces the receiver's provisional state (review F5).
			if (ack.state !== undefined) final.state = ack.state;

			return {
				content: [{ type: "text", text: ack.text }],
				details: {
					...final,
					to: address.recipient.label,
					agent: address.relation === "parent" ? undefined : address.member.agent,
					kind: input.kind,
				},
			};
		},
	});
}
