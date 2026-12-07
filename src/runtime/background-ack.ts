import { takeMoveReceipt } from "../session/inbox.ts";
import { isJsonObject, type JsonObject, readJsonNumber, readJsonString } from "../session/session-json.ts";
import { UNREADABLE_LETTER } from "./incoming-letter.ts";
import { isMovingState, notMovedParts } from "./receipt-state.ts";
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

async function awaitMoveReceipt(inbox: string, letterId: string, wait: MoveAckWait) {
	const deadline = Date.now() + (wait.timeoutMs ?? ACK_WAIT_MS);

	for (;;) {
		const receipt = takeMoveReceipt(inbox, letterId);

		if (receipt) return receipt;

		if (Date.now() >= deadline || wait.signal?.aborted) return undefined;
		// oxlint-disable-next-line no-await-in-loop -- Polling: each read follows the previous delay.
		await delay(wait.pollMs ?? ACK_POLL_MS, wait.signal);
	}
}

function oneLine(command: string) {
	const line = command.replace(/\s+/g, " ").trim();

	return line.length > COMMAND_CHARS ? `${line.slice(0, COMMAND_CHARS - 1)}…` : line;
}

function stringList(value: JsonObject[string]) {
	const names: string[] = [];

	if (!Array.isArray(value)) return names;

	for (const item of value) {
		const name = readJsonString(item);

		if (name !== undefined) names.push(name);
	}

	return names;
}

function movedText(label: string, receipt: JsonObject, letterId: string) {
	const jobId = readJsonString(receipt.jobId) ?? "?";
	const command = oneLine(readJsonString(receipt.command) ?? "");
	const ranMs = readJsonNumber(receipt.ranMs) ?? 0;
	const others = stringList(receipt.otherCalls);

	const open = [
		receipt.nested === true ? "the script that made it goes on" : "",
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

function notMovedText(label: string, reason: string, delivery: string, letterId: string) {
	const delivered = delivery.startsWith("the letter has no text")
		? "Your letter had no text, so nothing was delivered."
		: `Your note is delivered as a request (${delivery}).`;

	const interrupt = reason.startsWith("no bash call") ? ' To stop that call instead, send kind "interrupt".' : "";

	return `Nothing moved in ${label}: ${reason}. ${delivered}${interrupt} Message id: ${letterId}.`;
}

// WARNING: the result says what the child's runtime moved, never that its model went on.
export async function backgroundResult(
	recipient: { label: string; inbox: string },
	receipt: SentReceipt,
	wait: MoveAckWait = {},
) {
	if (receipt.verdict === "dropped") {
		return receipt.reason === UNREADABLE_LETTER
			? `${receipt.text} The child may run an older pi-subagents that does not know kind background: send kind interrupt or request instead.`
			: receipt.text;
	}

	if (receipt.verdict !== "accepted") return receipt.text;
	const notMoved = notMovedParts(receipt.state);

	if (notMoved) return notMovedText(recipient.label, notMoved.reason, notMoved.delivery, receipt.messageId);

	if (!isMovingState(receipt.state)) return receipt.text;
	const moved = await awaitMoveReceipt(recipient.inbox, receipt.messageId, wait);

	if (!moved || !isJsonObject(moved)) {
		return `Move asked of ${recipient.label}: not confirmed. Within 10 s its runtime reported no move. Check it with subagent_status before you act again. Message id: ${receipt.messageId}.`;
	}

	if (moved.moved === true) return movedText(recipient.label, moved, receipt.messageId);

	return `Not moved in ${recipient.label}: ${readJsonString(moved.reason) ?? "no reason given"}. Your note is delivered as a request. Message id: ${receipt.messageId}.`;
}
