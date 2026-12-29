import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import type { IncomingMessage } from "./message-envelope.ts";
import { cutChars } from "../text/cut-text.ts";
import { formatRan } from "../text/elapsed-format.ts";

const ARGS_CHARS = 2048;

const LINE_ARGS_CHARS = 200;

export interface StoppedCall {
	name: string;
	args: string;
	ranMs: number;
}

export interface LetterInterrupt {
	by: "parent";
	letterId: string;
	at: number;
	stopped: StoppedCall[];
	message: IncomingMessage;
}

// WARNING: the child's own runtime aborted the run at a time limit (ADR 0012); src/child/limits sends its message at the settle, so it needs no inbox.
export interface LimitInterrupt {
	by: "limit";
	at: number;
	stopped: StoppedCall[];
	message: Parameters<ExtensionAPI["sendMessage"]>[0];
}

export type PendingInterrupt = LetterInterrupt | LimitInterrupt;

interface RunInterruptSlot {
	pending: PendingInterrupt | undefined;
	settles: WeakMap<object, PendingInterrupt | undefined>;
}

declare global {
	var piSubagentsRunInterruptV2: RunInterruptSlot | undefined;
}

function slot() {
	return (globalThis.piSubagentsRunInterruptV2 ??= { pending: undefined, settles: new WeakMap() });
}

// WARNING: no deadline clears the fact; a cleared fact turns the late settle of a stuck call into the operator's Escape.
export function holdInterrupt(interrupt: PendingInterrupt) {
	slot().pending = interrupt;
}

export function interruptPending() {
	return slot().pending !== undefined;
}

export function settledByInterrupt(event: { aborted: boolean }) {
	const current = slot();

	if (current.settles.has(event)) return current.settles.get(event);
	const consumed = event.aborted ? current.pending : undefined;

	if (consumed) current.pending = undefined;
	current.settles.set(event, consumed);

	return consumed;
}

export function interruptOnlySignal(signal: AbortSignal | undefined) {
	if (!signal) return undefined;
	const interrupted = new AbortController();

	const onAbort = () => {
		if (interruptPending()) interrupted.abort(signal.reason);
	};

	if (signal.aborted) onAbort();
	else signal.addEventListener("abort", onAbort, { once: true });

	return interrupted.signal;
}

export function describeStoppedCalls(stopped: readonly StoppedCall[]) {
	return stopped
		.map((call) => `${call.name} ${cutChars(call.args, LINE_ARGS_CHARS)} after ${formatRan(call.ranMs)}`)
		.join("; ");
}

export function interruptLine(stopped: readonly StoppedCall[]) {
	const what =
		stopped.length > 0
			? `It stopped ${describeStoppedCalls(stopped)}.`
			: "No tool call was running; it stopped your model request.";

	return `Your parent interrupted your run on purpose to send this message. ${what} Do not repeat a stopped call unless the message asks for it.`;
}

export function trackRunningCalls(pi: Pick<ExtensionAPI, "on">) {
	const running = new Map<string, { name: string; args: string; startedAt: number; nested: boolean }>();

	pi.on("tool_execution_start", (event) => {
		running.set(event.toolCallId, {
			name: event.toolName,
			args: cutChars(JSON.stringify(event.args ?? {}), ARGS_CHARS),
			startedAt: Date.now(),
			nested: Boolean(event.parentToolCallId),
		});
	});
	pi.on("tool_execution_end", (event) => {
		running.delete(event.toolCallId);
	});
	pi.on("agent_end", () => running.clear());

	return {
		openTools: () => [...running.values()].filter((call) => !call.nested),
		stopped(now = Date.now()) {
			return [...running.values()]
				.toSorted((a, b) => a.startedAt - b.startedAt)
				.map((call) => ({ name: call.name, args: call.args, ranMs: now - call.startedAt }) satisfies StoppedCall);
		},
	};
}
