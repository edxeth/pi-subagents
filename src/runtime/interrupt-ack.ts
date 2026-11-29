import { type ChildStateSnapshot, readChildStateSidecar } from "../session/child-state-sidecar.ts";
import { sessionPathForInbox, takeInterruptAck } from "../session/inbox.ts";
import { SUBAGENT_LAUNCH_TOOL_NAMES } from "../tools/tool-names.ts";
import { UNREADABLE_LETTER } from "./incoming-letter.ts";
import { describeStoppedCalls, formatRan } from "./run-interrupt.ts";

const ACK_WAIT_MS = 10_000;

const ACK_POLL_MS = 100;

type ChildInterrupt = NonNullable<ChildStateSnapshot["interrupt"]>;

export type InterruptAck =
	| { resumed: true; interrupt?: ChildInterrupt }
	| { resumed: false; interrupt?: ChildInterrupt; stillRunning?: { name: string; startedAt: number } };

export interface InterruptAckWait {
	timeoutMs?: number;
	pollMs?: number;
	signal?: AbortSignal;
}

function delay(ms: number, signal: AbortSignal | undefined) {
	return new Promise<void>((resolve) => {
		// WARNING: not unref'd: the tool call awaits it, and it ends within the acknowledgement wait.
		const timer = setTimeout(done, ms);

		function done() {
			clearTimeout(timer);
			signal?.removeEventListener("abort", done);
			resolve();
		}

		signal?.addEventListener("abort", done, { once: true });
	});
}

function stateOf(inbox: string, letterId: string) {
	const sessionFile = sessionPathForInbox(inbox);
	const read = sessionFile ? readChildStateSidecar(sessionFile) : undefined;

	if (read?.kind !== "ok" || read.state.interrupt?.letterId !== letterId) return undefined;
	const { interrupt, runningTools } = read.state;
	const oldCall = runningTools.findLast((tool) => tool.startedAt <= interrupt.at);

	return { interrupt, stillRunning: oldCall && { name: oldCall.name, startedAt: oldCall.startedAt } };
}

export async function awaitInterruptAck(inbox: string, letterId: string, wait: InterruptAckWait = {}) {
	const deadline = Date.now() + (wait.timeoutMs ?? ACK_WAIT_MS);

	for (;;) {
		const acknowledged = takeInterruptAck(inbox, letterId) !== undefined;
		const state = stateOf(inbox, letterId);

		if (acknowledged || state?.interrupt.resumedAt !== undefined) {
			return (state ? { resumed: true, interrupt: state.interrupt } : { resumed: true }) satisfies InterruptAck;
		}

		if (Date.now() >= deadline || wait.signal?.aborted) {
			if (!state) return { resumed: false } satisfies InterruptAck;
			const { interrupt, stillRunning } = state;

			return (
				stillRunning ? { resumed: false, interrupt, stillRunning } : { resumed: false, interrupt }
			) satisfies InterruptAck;
		}

		// oxlint-disable-next-line no-await-in-loop -- Polling: each read follows the previous delay.
		await delay(wait.pollMs ?? ACK_POLL_MS, wait.signal);
	}
}

function stoppedText(interrupt: ChildInterrupt | undefined) {
	if (!interrupt) return "stopped its running call";

	return interrupt.stopped.length > 0
		? `stopped ${describeStoppedCalls(interrupt.stopped)}`
		: "stopped its model request";
}

function grandchildNote(interrupt: ChildInterrupt | undefined) {
	return interrupt?.stopped.some((call) => SUBAGENT_LAUNCH_TOOL_NAMES.has(call.name)) === true
		? " A subagent call that waited for its child stopped that child too."
		: "";
}

export function interruptAckText(label: string, letterId: string, ack: InterruptAck, now = Date.now()) {
	if (ack.resumed) {
		return `Interrupted ${label}: ${stoppedText(ack.interrupt)}; your message started its next run.${grandchildNote(ack.interrupt)} Message id: ${letterId}.`;
	}

	const kill =
		"The child is not killed; if it must stop now, use subagent_kill and then subagent_resume with the message.";

	if (ack.stillRunning) {
		const ran = formatRan(now - ack.stillRunning.startedAt);

		return `Interrupt sent to ${label}: not stopped yet (${ack.stillRunning.name} still running ${ran}); the message is delivered when the call ends. ${kill} Message id: ${letterId}.`;
	}

	return (
		`Interrupt sent to ${label}: not confirmed. Within 10 s the child confirmed neither the stop nor a new run with your message, and its state shows no call left from before the interrupt. ` +
		`Check it with subagent_status before you act again. Message id: ${letterId}.`
	);
}

export function deliveredWithoutStopText(receiptText: string) {
	return `${receiptText} Delivered without stopping: the child was idle or holding, so nothing was interrupted.`;
}

export function unreadInterruptHint(reason: string | undefined) {
	return reason === UNREADABLE_LETTER
		? " The child may run an older pi-subagents that does not know kind interrupt: send kind request instead."
		: "";
}
