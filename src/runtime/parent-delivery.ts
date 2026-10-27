import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { wakeDurableTurn } from "./durable-turn.ts";
import { sendSteerSurvivingEscape } from "./steer-survives-escape.ts";

/** What a watcher needs of the parent runtime to report a child's outcome. */
export type ParentMessageSink = Pick<ExtensionAPI, "sendMessage">;

type ParentMessage = Parameters<ParentMessageSink["sendMessage"]>;

/**
 * Where a child's report goes. A watcher keeps the `pi` of the runtime that
 * launched the child, but Pi's `/reload` replaces that runtime in the same
 * process, and the old `pi` throws on use from then on. The parent's reload
 * shutdown suspends its runtime: a report sent through it is held. The next
 * runtime's `session_start` succeeds every suspended runtime and delivers the
 * held reports; a later report goes straight to the newest runtime.
 */
interface ParentDelivery {
	/** The runtime that took over from each reloaded one. */
	successors: WeakMap<ParentMessageSink, ParentMessageSink>;
	/** Runtimes between their reload shutdown and the next `session_start`. */
	suspended: Set<ParentMessageSink>;
	held: ParentMessage[];
}

declare global {
	/** Kept across module evaluations like `piSubagentsOutstandingWorkV1`: both runtimes of a reload use it. */
	var piSubagentsParentDeliveryV1: ParentDelivery | undefined;
}

const delivery = (globalThis.piSubagentsParentDeliveryV1 ??= {
	successors: new WeakMap(),
	suspended: new Set(),
	held: [],
});

function newestRuntimeOf(pi: ParentMessageSink): ParentMessageSink {
	let current = pi;

	for (let next = delivery.successors.get(current); next; next = delivery.successors.get(current)) current = next;

	return current;
}

/** Whether Pi queues this message for the running agent: a steer or follow-up that triggers a turn. */
function queuesForRun(options: ParentMessage[1]): boolean {
	return options?.triggerTurn !== false && options?.deliverAs !== "nextTurn";
}

/**
 * A sink that reports through `pi`, or through the runtime that replaced it on
 * a reload. A report queued for the run ends a print-mode parent's durable
 * turn hold, so Pi continues the run with it (`durable-turn.ts`).
 */
export function parentMessageSink(pi: ParentMessageSink): ParentMessageSink {
	return {
		sendMessage: (...message) => {
			const current = newestRuntimeOf(pi);

			if (delivery.suspended.has(current)) {
				delivery.held.push(message);

				return;
			}

			sendSteerSurvivingEscape(current, ...message);

			if (queuesForRun(message[1])) wakeDurableTurn();
		},
	};
}

/** The parent's reload shutdown: reports through `pi` are held until the next runtime starts. */
export function suspendParentDelivery(pi: ParentMessageSink): void {
	delivery.suspended.add(pi);
}

/** A parent runtime started: it takes over from every suspended runtime and receives the reports they held. */
export function resumeParentDelivery(pi: ParentMessageSink): void {
	for (const previous of delivery.suspended) {
		if (previous !== pi) delivery.successors.set(previous, pi);
	}

	delivery.suspended.clear();

	for (const message of delivery.held.splice(0)) sendSteerSurvivingEscape(pi, ...message);
}

export function resetParentDeliveryForTest(): void {
	delivery.suspended.clear();
	delivery.held.length = 0;
}
