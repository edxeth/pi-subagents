import { takeMoveReceipt } from "../session/inbox.ts";
import { type JsonObject, readJsonNumber, readJsonString } from "../session/session-json.ts";
import { inlinePlain } from "../tools/jobs/jobs-plain-text.ts";
import { commandPreview } from "./command-preview.ts";
import { UNREADABLE_LETTER } from "./incoming-letter.ts";
import {
	isMovingState,
	movedState,
	NOTE_DELIVERED,
	notMovedParts,
	notMovedState,
	SILENT_DELIVERY,
	unconfirmedState,
} from "./receipt-state.ts";
import { formatRan } from "./run-interrupt.ts";

const ACK_WAIT_MS = 10_000;

const ACK_POLL_MS = 100;

const COMMAND_CHARS = 200;

export interface MoveAckWait {
	timeoutMs?: number;
	pollMs?: number;
	signal?: AbortSignal;
}

interface SentReceipt {
	verdict: string;
	text: string;
	state?: string;
	reason?: string;
	messageId: string;
}

function delay(ms: number, signal: AbortSignal | undefined) {
	return new Promise<void>((resolve) => {
		// WARNING: not unref'd: the tool call awaits it, and it ends within the move receipt's wait.
		const timer = setTimeout(done, ms);

		function done() {
			clearTimeout(timer);
			signal?.removeEventListener("abort", done);
			resolve();
		}

		signal?.addEventListener("abort", done, { once: true });
	});
}

type MoveRead = { kind: "receipt"; receipt: JsonObject } | { kind: "none" } | { kind: "unreadable"; reason: string };

// WARNING: the letter went out before this wait: a receipt that cannot be read leaves the move unknown, never refused (review F5).
async function awaitMoveReceipt(inbox: string, letterId: string, wait: MoveAckWait) {
	const deadline = Date.now() + (wait.timeoutMs ?? ACK_WAIT_MS);

	for (;;) {
		let receipt;

		try {
			receipt = takeMoveReceipt(inbox, letterId);
		} catch (error) {
			return { kind: "unreadable", reason: error instanceof Error ? error.message : String(error) } satisfies MoveRead;
		}

		if (receipt) return { kind: "receipt", receipt } satisfies MoveRead;

		if (Date.now() >= deadline || wait.signal?.aborted) return { kind: "none" } satisfies MoveRead;
		// oxlint-disable-next-line no-await-in-loop -- Polling: each read follows the previous delay.
		await delay(wait.pollMs ?? ACK_POLL_MS, wait.signal);
	}
}

function stringList(value: JsonObject[string]) {
	const names: string[] = [];

	if (!Array.isArray(value)) return names;

	for (const item of value) {
		const name = readJsonString(item);

		if (name !== undefined) names.push(inlinePlain(name));
	}

	return names;
}

function movedText(label: string, receipt: JsonObject, letterId: string) {
	const jobId = inlinePlain(readJsonString(receipt.jobId) ?? "?");
	const command = commandPreview(readJsonString(receipt.command) ?? "", COMMAND_CHARS);
	const ranMs = readJsonNumber(receipt.ranMs) ?? 0;
	const others = stringList(receipt.otherCalls);

	const open = [
		receipt.nested === true
			? "inside the script that made it, the call failed with an error; the script goes on only where it catches that error"
			: "",
		others.length > 0 ? `other calls of its batch still keep its turn open: ${others.join(", ")}` : "",
	].filter((part) => part !== "");

	const rest = open.length > 0 ? `; ${open.join("; ")}` : "";

	const stop =
		receipt.stoppable === true
			? ""
			: ` ${label} has no exec_command, so the job cannot be stopped: it ends by itself, at its own timeout, or with ${label}.`;

	return (
		`Moved ${label}'s bash call to the background: job ${jobId} (${command}, ran ${formatRan(ranMs)}). ` +
		`The call returned${rest}. Its exit message goes to ${label}, not to you.${stop} Message id: ${letterId}.`
	);
}

function deliverySentence(delivery: string) {
	return delivery === SILENT_DELIVERY
		? "Your letter had no text, so nothing was delivered."
		: `Your note is delivered as a request (${inlinePlain(delivery)}).`;
}

function notMovedText(label: string, reason: string, delivery: string, letterId: string) {
	const interrupt = reason.startsWith("no bash call") ? ' To stop that call instead, send kind "interrupt".' : "";

	return `Nothing moved in ${label}: ${inlinePlain(reason)}. ${deliverySentence(delivery)}${interrupt} Message id: ${letterId}.`;
}

export interface BackgroundAck {
	text: string;
	// WARNING: the final state for the tool's details, written over the receiver's provisional one; undefined keeps the receipt's.
	state?: string;
}

// WARNING: what a letter the receiver accepted as moving delivered: a letter with text was shown as a request, one without text nothing (src/runtime/message-receiver.ts).
function lateDelivery(body: string) {
	return body.trim() === "" ? SILENT_DELIVERY : NOTE_DELIVERED;
}

function lateDeliverySentence(delivery: string) {
	return delivery === SILENT_DELIVERY
		? "Your letter had no text, so nothing was delivered."
		: "Your note is delivered as a request.";
}

// WARNING: the result says what the child's runtime moved, never that its model went on; delivery and the move's verdict are separate, and only what was observed is said (review F5).
export async function backgroundResult(
	recipient: { label: string; inbox: string },
	receipt: SentReceipt,
	body: string,
	wait: MoveAckWait = {},
) {
	if (receipt.verdict === "dropped") {
		return {
			text:
				receipt.reason === UNREADABLE_LETTER
					? `${receipt.text} The child may run an older pi-subagents that does not know kind background: send kind interrupt or request instead.`
					: receipt.text,
		} satisfies BackgroundAck;
	}

	if (receipt.verdict !== "accepted") return { text: receipt.text } satisfies BackgroundAck;
	const notMoved = notMovedParts(receipt.state);

	if (notMoved) {
		return {
			text: notMovedText(recipient.label, notMoved.reason, notMoved.delivery, receipt.messageId),
		} satisfies BackgroundAck;
	}

	if (!isMovingState(receipt.state)) return { text: receipt.text } satisfies BackgroundAck;
	const read = await awaitMoveReceipt(recipient.inbox, receipt.messageId, wait);
	const delivery = lateDelivery(body);
	const delivered = lateDeliverySentence(delivery);

	if (read.kind !== "receipt") {
		const why =
			read.kind === "none"
				? "Within 10 s its runtime reported no move."
				: `Its move receipt could not be read: ${inlinePlain(read.reason)}.`;

		return {
			text: `Move asked of ${recipient.label}: not confirmed. ${why} ${delivered} Check it with subagent_status before you act again. Message id: ${receipt.messageId}.`,
			state: unconfirmedState(delivery),
		} satisfies BackgroundAck;
	}

	const moved = read.receipt;

	if (moved.moved === true) {
		return {
			text: movedText(recipient.label, moved, receipt.messageId),
			state: movedState(inlinePlain(readJsonString(moved.jobId) ?? "?"), delivery),
		} satisfies BackgroundAck;
	}

	const reason = inlinePlain(readJsonString(moved.reason) ?? "no reason given");

	return {
		text: `Not moved in ${recipient.label}: ${reason}. ${delivered} Message id: ${receipt.messageId}.`,
		state: notMovedState(reason, delivery),
	} satisfies BackgroundAck;
}
