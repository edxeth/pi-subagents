import { type ChildStateSnapshot, readChildStateSidecar } from "../child-state/child-state-sidecar.ts";
import { sessionPathForInbox, takeInterruptAck } from "./inbox.ts";
import { SUBAGENT_LAUNCH_TOOL_NAMES } from "../tools/tool-names.ts";
import { olderChildHint } from "./incoming-letter.ts";
import { ACK_WAIT_MS, pollReceipt, type ReceiptWait } from "./receipt-wait.ts";
import type { MessageRecipient, SendReceipt } from "./message-sender.ts";
import { readReceiptState } from "./receipt-state.ts";
import { describeStoppedCalls } from "./run-interrupt.ts";
import { formatRan } from "../text/elapsed-format.ts";

type ChildInterrupt = NonNullable<ChildStateSnapshot["interrupt"]>;

export type InterruptAck =
	| { resumed: true; interrupt?: ChildInterrupt }
	| { resumed: false; interrupt?: ChildInterrupt; stillRunning?: { name: string; startedAt: number } };

function stateOf(inbox: string, letterId: string) {
	const sessionFile = sessionPathForInbox(inbox);
	const read = sessionFile ? readChildStateSidecar(sessionFile) : undefined;

	if (read?.kind !== "ok" || read.state.interrupt?.letterId !== letterId) return undefined;
	const { interrupt, runningTools } = read.state;
	const oldCall = runningTools.findLast((tool) => tool.startedAt <= interrupt.at);

	return { interrupt, stillRunning: oldCall && { name: oldCall.name, startedAt: oldCall.startedAt } };
}

export async function awaitInterruptAck(inbox: string, letterId: string, wait: ReceiptWait = {}) {
	const resumed = await pollReceipt(
		() => {
			const acknowledged = takeInterruptAck(inbox, letterId) !== undefined;
			const interrupt = stateOf(inbox, letterId)?.interrupt;

			if (!acknowledged && interrupt?.resumedAt === undefined) return undefined;

			return (interrupt ? { resumed: true, interrupt } : { resumed: true }) satisfies InterruptAck;
		},
		wait.timeoutMs ?? ACK_WAIT_MS,
		wait.signal,
	);

	return resumed ?? ({ resumed: false, ...stateOf(inbox, letterId) } satisfies InterruptAck);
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
		`Interrupt sent to ${label}: not confirmed. Within ${ACK_WAIT_MS / 1000} s the child confirmed neither the stop nor a new run with your message, and its state shows no call left from before the interrupt. ` +
		`Check it with subagent_status before you act again. Message id: ${letterId}.`
	);
}

export async function interruptResult(recipient: MessageRecipient, receipt: SendReceipt, wait: ReceiptWait = {}) {
	if (receipt.verdict === "dropped") return receipt.text + olderChildHint(receipt.reason, "interrupt", "request");

	if (receipt.verdict !== "accepted") return receipt.text;

	if (readReceiptState(receipt.state).kind !== "interrupting") {
		return `${receipt.text} Delivered without stopping: the child was idle or holding, so nothing was interrupted.`;
	}

	return interruptAckText(
		recipient.label,
		receipt.messageId,
		await awaitInterruptAck(recipient.inbox, receipt.messageId, wait),
	);
}
