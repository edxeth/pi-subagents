import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { durableTurnEnabled, durableTurnHolding } from "./durable-turn.ts";
import { settledByInterrupt } from "./run-interrupt.ts";
import { trackUnsettledRun, type UnsettledRunSlot } from "./unsettled-run.ts";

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
