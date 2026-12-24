import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { durableTurnEnabled, durableTurnHolding } from "../child-run/durable-turn.ts";
import { settledByInterrupt } from "./run-interrupt.ts";
import { trackUnsettledRun, type UnsettledRunSlot } from "../child-run/unsettled-run.ts";

export type ReceiverActivity = "running" | "held" | "idle";

export interface DeliveryStateSlot extends UnsettledRunSlot {
	stopped?: boolean;
	runs?: number;
}

export interface DeliveryState {
	activity(ctx: ExtensionContext): ReceiverActivity;
	stopped(): boolean;
	runs(): number;
}

// WARNING: Escape in an answer hold stops mail as Escape on a run does: the one quiet state of the receiver's slot, which typed operator input clears.
export function stopInboxDelivery() {
	const slot: DeliveryStateSlot | undefined = globalThis.piSubagentsMessageReceiverV1;

	if (slot) slot.stopped = true;
}

// WARNING: an operator handback that is no typed input (/auto-exit; Pi emits no input event for an extension command) must clear the stop too, or nothing can wake the session again.
export function resumeInboxDelivery() {
	const slot: DeliveryStateSlot | undefined = globalThis.piSubagentsMessageReceiverV1;

	if (slot) slot.stopped = false;
}

export function trackDeliveryState(pi: ExtensionAPI, slot: DeliveryStateSlot) {
	const run = trackUnsettledRun(pi, slot, (event) => {
		if (event.aborted && !settledByInterrupt(event)) slot.stopped = true;
	});

	let compacting = false;

	pi.on("session_start", (event) => {
		compacting = false;

		if (event.reason !== "reload") slot.stopped = false;
	});

	pi.on("agent_start", () => {
		slot.runs = (slot.runs ?? 0) + 1;
	});

	pi.on("input", (event) => {
		if (event.source !== "extension") slot.stopped = false;

		return { action: "continue" as const };
	});

	pi.on("session_before_compact", () => {
		compacting = true;
	});

	const endCompaction = () => {
		compacting = false;
	};

	pi.on("session_compact", endCompaction);
	pi.on("session_compact_failed", endCompaction);

	return {
		activity(ctx) {
			if (compacting) return "held";

			if (!run.unsettled()) return ctx.isIdle() ? "idle" : "held";

			if (ctx.isIdle()) return "held";
			const signal = ctx.signal;

			if (signal !== undefined) return signal.aborted ? "held" : "running";

			return durableTurnEnabled(ctx.mode) && durableTurnHolding() ? "running" : "held";
		},
		stopped: () => slot.stopped === true,
		runs: () => slot.runs ?? 0,
	} satisfies DeliveryState;
}
