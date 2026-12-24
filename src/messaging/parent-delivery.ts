import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { wakeDurableTurn } from "../child-run/durable-turn.ts";
import { sendSteerSurvivingEscape } from "./steer-survives-escape.ts";

export type ParentMessageSink = Pick<ExtensionAPI, "sendMessage">;

type ParentUsageRecord = Parameters<ExtensionAPI["appendUsage"]>[0];

// WARNING: Pi before 1.8.0 has no appendUsage; such a parent records no child usage.
type ParentRuntime = ParentMessageSink & Partial<Pick<ExtensionAPI, "appendUsage">>;

type ParentDeliverySink = ParentMessageSink & { appendUsage(record: ParentUsageRecord): void };

type ParentMessage = Parameters<ParentMessageSink["sendMessage"]>;

interface ParentDelivery {
	successors: WeakMap<ParentRuntime, ParentRuntime>;
	suspended: Set<ParentRuntime>;
	held: ParentMessage[];
}

declare global {
	var piSubagentsParentDeliveryV1: ParentDelivery | undefined;
	var piSubagentsHeldParentUsageV1: ParentUsageRecord[] | undefined;
}

const heldUsage = (globalThis.piSubagentsHeldParentUsageV1 ??= []);

const delivery = (globalThis.piSubagentsParentDeliveryV1 ??= {
	successors: new WeakMap(),
	suspended: new Set(),
	held: [],
});

function newestRuntimeOf(pi: ParentRuntime) {
	let current = pi;

	for (let next = delivery.successors.get(current); next; next = delivery.successors.get(current)) current = next;

	return current;
}

function queuesForRun(options: ParentMessage[1]) {
	return options?.triggerTurn !== false && options?.deliverAs !== "nextTurn";
}

export function parentMessageSink(pi: ParentRuntime) {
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
		appendUsage: (record) => {
			const current = newestRuntimeOf(pi);

			if (delivery.suspended.has(current)) heldUsage.push(record);
			else current.appendUsage?.(record);
		},
	} satisfies ParentDeliverySink;
}

export function suspendParentDelivery(pi: ParentRuntime) {
	delivery.suspended.add(pi);
}

export function resumeParentDelivery(pi: ParentRuntime) {
	for (const previous of delivery.suspended) {
		if (previous !== pi) delivery.successors.set(previous, pi);
	}

	delivery.suspended.clear();

	for (const message of delivery.held.splice(0)) sendSteerSurvivingEscape(pi, ...message);

	for (const record of heldUsage.splice(0)) pi.appendUsage?.(record);
}

export function resetParentDeliveryForTest() {
	delivery.suspended.clear();
	delivery.held.length = 0;
	heldUsage.length = 0;
}
