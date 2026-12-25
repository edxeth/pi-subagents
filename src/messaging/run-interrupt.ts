import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import type { IncomingMessage } from "./claimed-letter-recovery.ts";
import { formatElapsed } from "../text/elapsed-format.ts";

const ARGS_CHARS = 2048;

const LINE_ARGS_CHARS = 200;

const MS_PER_SECOND = 1000;

const SECONDS_WITH_TENTHS = 60;

export interface StoppedCall {
	name: string;
	args: string;
	ranMs: number;
}

export interface PendingInterrupt {
	letterId: string;
	at: number;
	stopped: StoppedCall[];
	message: IncomingMessage;
}

interface RunInterruptSlot {
	pending: PendingInterrupt | undefined;
	settles: WeakMap<object, PendingInterrupt | undefined>;
}

declare global {
	var piSubagentsRunInterruptV1: RunInterruptSlot | undefined;
}

function slot() {
	return (globalThis.piSubagentsRunInterruptV1 ??= { pending: undefined, settles: new WeakMap() });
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

function cap(text: string, chars: number) {
	return text.length > chars ? `${text.slice(0, chars - 1)}…` : text;
}

export function formatRan(ms: number) {
	const seconds = ms / MS_PER_SECOND;

	return seconds < SECONDS_WITH_TENTHS ? `${seconds.toFixed(1)}s` : formatElapsed(seconds);
}

export function describeStoppedCalls(stopped: readonly StoppedCall[]) {
	return stopped
		.map((call) => `${call.name} ${cap(call.args, LINE_ARGS_CHARS)} after ${formatRan(call.ranMs)}`)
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
			args: cap(JSON.stringify(event.args ?? {}), ARGS_CHARS),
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
