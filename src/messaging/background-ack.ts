import { type MoveReceipt, takeMoveReceipt } from "./inbox.ts";
import { inlinePlain } from "../text/plain-text.ts";
import { commandPreview } from "../text/command-preview.ts";
import { olderChildHint } from "./incoming-letter.ts";
import type { SendReceipt } from "./message-sender.ts";
import {
	moveDelivery,
	movedState,
	NOTE_DELIVERED,
	notMovedState,
	readReceiptState,
	SILENT_DELIVERY,
	unconfirmedState,
} from "./receipt-state.ts";
import { ACK_WAIT_MS, pollReceipt, type ReceiptWait } from "./receipt-wait.ts";
import { formatRan } from "../text/elapsed-format.ts";

const COMMAND_CHARS = 200;

// WARNING: the letter went out before this wait: a receipt that cannot be read leaves the move unknown, never refused (review F5).
function readMoveReceipt(inbox: string, letterId: string) {
	try {
		return takeMoveReceipt(inbox, letterId);
	} catch (error) {
		return {
			kind: "unreadable",
			reason: error instanceof Error ? error.message : String(error),
		} satisfies MoveReceipt;
	}
}

export function awaitMoveReceipt(inbox: string, letterId: string, wait: ReceiptWait) {
	return pollReceipt(() => readMoveReceipt(inbox, letterId), wait.timeoutMs ?? ACK_WAIT_MS, wait.signal);
}

function movedText(label: string, receipt: Extract<MoveReceipt, { kind: "moved" }>, letterId: string) {
	const jobId = inlinePlain(receipt.jobId);
	const command = commandPreview(receipt.command, COMMAND_CHARS);
	const others = receipt.otherCalls.map(inlinePlain);

	const open = [
		receipt.nested
			? "inside the script that made it, the call failed with an error; the script goes on only where it catches that error"
			: "",
		others.length > 0 ? `other calls of its batch still keep its turn open: ${others.join(", ")}` : "",
	].filter((part) => part !== "");

	const rest = open.length > 0 ? `; ${open.join("; ")}` : "";

	const stop = receipt.stoppable
		? ""
		: ` ${label} has no exec_command, so the job cannot be stopped: it ends by itself, at its own timeout, or with ${label}.`;

	return (
		`Moved ${label}'s bash call to the background: job ${jobId} (${command}, ran ${formatRan(receipt.ranMs)}). ` +
		`The call returned${rest}. Its exit message goes to ${label}, not to you.${stop} Message id: ${letterId}.`
	);
}

function deliverySentence(delivery: string) {
	if (delivery === SILENT_DELIVERY) return "Your letter had no text, so nothing was delivered.";

	if (delivery === NOTE_DELIVERED) return "Your note is delivered as a request.";

	return `Your note is delivered as a request (${inlinePlain(delivery)}).`;
}

type NotMoved = Extract<ReturnType<typeof readReceiptState>, { kind: "not-moved" }>;

function notMovedText(label: string, { reason, noCall, delivery }: NotMoved, letterId: string) {
	const interrupt = noCall ? ' To stop that call instead, send kind "interrupt".' : "";

	return `Nothing moved in ${label}: ${inlinePlain(reason)}. ${deliverySentence(delivery)}${interrupt} Message id: ${letterId}.`;
}

function unconfirmedReason(receipt: Extract<MoveReceipt, { kind: "unreadable" }> | undefined, aborted: boolean) {
	if (receipt) return `Its move receipt could not be read: ${inlinePlain(receipt.reason)}.`;

	return aborted
		? "The wait was stopped before its runtime reported a move."
		: `Within ${ACK_WAIT_MS / 1000} s its runtime reported no move.`;
}

export interface BackgroundAck {
	text: string;
	// WARNING: the final state for the tool's details, written over the receiver's provisional one; undefined keeps the receipt's.
	state?: string;
}

// WARNING: the result says what the child's runtime moved, never that its model went on; delivery and the move's verdict are separate, and only what was observed is said (review F5).
export async function backgroundResult(
	recipient: { label: string; inbox: string },
	receipt: SendReceipt,
	body: string,
	wait: ReceiptWait = {},
) {
	const { messageId } = receipt;

	if (receipt.verdict === "dropped") {
		return {
			text: receipt.text + olderChildHint(receipt.reason, "background", "interrupt or request"),
		} satisfies BackgroundAck;
	}

	if (receipt.verdict !== "accepted") return { text: receipt.text } satisfies BackgroundAck;
	const early = readReceiptState(receipt.state);

	if (early.kind === "not-moved") {
		return { text: notMovedText(recipient.label, early, messageId) } satisfies BackgroundAck;
	}

	if (early.kind !== "moving") return { text: receipt.text } satisfies BackgroundAck;

	const moved = await awaitMoveReceipt(recipient.inbox, messageId, wait);

	const delivery = moveDelivery(body);
	const delivered = deliverySentence(delivery);

	if (moved === undefined || moved.kind === "unreadable") {
		const why = unconfirmedReason(moved, wait.signal?.aborted === true);

		return {
			text: `Move asked of ${recipient.label}: not confirmed. ${why} ${delivered} Check it with subagent_status before you act again. Message id: ${messageId}.`,
			state: unconfirmedState(delivery),
		} satisfies BackgroundAck;
	}

	if (moved.kind === "moved") {
		return {
			text: movedText(recipient.label, moved, messageId),
			state: movedState(inlinePlain(moved.jobId), delivery),
		} satisfies BackgroundAck;
	}

	const reason = inlinePlain(moved.reason);

	return {
		text: `Not moved in ${recipient.label}: ${reason}. ${delivered} Message id: ${messageId}.`,
		state: notMovedState(reason, delivery),
	} satisfies BackgroundAck;
}
