import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { wakeDurableTurn } from "./durable-turn.ts";
import { sendSteerSurvivingEscape } from "./steer-survives-escape.ts";

export type ParentMessageSink = Pick<ExtensionAPI, "sendMessage">;

type ParentMessage = Parameters<ParentMessageSink["sendMessage"]>;

interface ParentDelivery {
	successors: WeakMap<ParentMessageSink, ParentMessageSink>;
	suspended: Set<ParentMessageSink>;
	held: ParentMessage[];
}

declare global {
	var piSubagentsParentDeliveryV1: ParentDelivery | undefined;
}

const delivery = (globalThis.piSubagentsParentDeliveryV1 ??= {
	successors: new WeakMap(),
	suspended: new Set(),
	held: [],
});

function newestRuntimeOf(pi: ParentMessageSink) {
	let current = pi;

	for (let next = delivery.successors.get(current); next; next = delivery.successors.get(current)) current = next;

	return current;
}

function queuesForRun(options: ParentMessage[1]) {
	return options?.triggerTurn !== false && options?.deliverAs !== "nextTurn";
}

export function parentMessageSink(pi: ParentMessageSink) {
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
	} satisfies ParentMessageSink;
}

export function suspendParentDelivery(pi: ParentMessageSink) {
	delivery.suspended.add(pi);
}

export function resumeParentDelivery(pi: ParentMessageSink) {
	for (const previous of delivery.suspended) {
		if (previous !== pi) delivery.successors.set(previous, pi);
	}

	delivery.suspended.clear();

	for (const message of delivery.held.splice(0)) sendSteerSurvivingEscape(pi, ...message);
}

export function resetParentDeliveryForTest() {
	delivery.suspended.clear();
	delivery.held.length = 0;
}
