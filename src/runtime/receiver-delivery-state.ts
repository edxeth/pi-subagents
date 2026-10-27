import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { durableTurnEnabled, durableTurnHolding } from "./durable-turn.ts";
import { trackUnsettledRun, type UnsettledRunSlot } from "./unsettled-run.ts";

/**
 * What a message receiver needs to know about its session before it shows a
 * letter (ADR 0006, "Delivery by receiver state"), from Pi's own events and
 * never from a timer.
 *
 * Pi 1.4.0's `isIdle()` is false both while a run is active and while a
 * compaction or a branch summary runs (`core/agent-session.js`, `isIdle`), but
 * only an active run takes a steer: `sendCustomMessage` with `triggerTurn:
 * true` outside a run starts one (`_startRun`). So the receiver delivers only
 * with positive evidence of a run (`agent_start` until `agent_settled`
 * reaches this receiver: the unsettled-run gate of `unsettled-run.ts`, kept
 * across `/reload`), holds letters in the inbox while a compaction runs
 * (`session_before_compact` until `session_compact` or
 * `session_compact_failed`) and in any other busy state without a run, and
 * decides again, budgets included, once the session is idle or running. A
 * held letter is not claimed, so its sender sees "queued". Pi reports idle
 * before its `agent_settled` handlers have run, so an idle session whose run
 * has not settled for the receiver holds letters too: the settle may yet
 * report an Escape, and a wake sent then would start a run after it.
 *
 * Within a run, a steer goes only into a live agent loop: the run's abort
 * signal (`ctx.signal`) exists and is not aborted. Between the loops of a run
 * (before the first loop, retries, the settle boundary) Pi exposes no signal,
 * so an abort there cannot be seen, and a steer queued after Escape cleared
 * Pi's queues would stay queued for the next run while the receiver shows the
 * letter again after the aborted run (`claimed-letter-recovery.ts`): it would
 * be recorded twice. So the letter waits in the inbox until the loop runs or
 * the run settles. One exception: a print-mode session's durable turn holds
 * its run at the settle boundary while its children run (`durable-turn.ts`).
 * Print mode has no Escape that could clear Pi's queue, and the hold ends
 * when a steer is queued, so Pi continues the run with it: a letter is shown
 * as a steer then.
 *
 * The stopped state: a run that ends with `aborted: true` (the operator's
 * Escape) leaves the session stopped until the operator's next input (an
 * `input` event that does not come from an extension). While it holds, a
 * letter is recorded without a turn, so mail does not restart a run the
 * operator just stopped. The latch is set in the same step that opens the
 * unsettled-run gate, so no poll sees the gate open before the latch. It
 * lives in the receiver's versioned slot, so it survives `/reload`; another
 * session start (a new session, a resume) clears it. The result-delivery side of Escape (ticket 02) is separate.
 *
 * Typebox-free: it runs in the child extension graph.
 */

/** `running`: a live agent loop takes a steer. `held`: busy otherwise; leave letters queued. `idle`: no run, nothing busy. */
export type ReceiverActivity = "running" | "held" | "idle";

/** The part of the receiver's reload slot this module owns. */
export interface DeliveryStateSlot extends UnsettledRunSlot {
	/** The operator stopped the last run and gave no input since. */
	stopped?: boolean;
	/** `agent_start` events this process has seen, across reloads. */
	runs?: number;
}

export interface DeliveryState {
	activity(ctx: ExtensionContext): ReceiverActivity;
	stopped(): boolean;
	/** `agent_start` events this process has seen; a run started after a moment has a higher count. */
	runs(): number;
}

export function trackDeliveryState(pi: ExtensionAPI, slot: DeliveryStateSlot): DeliveryState {
	// The stopped state is set in the same step that opens the gate, so no poll sees the gap.
	const run = trackUnsettledRun(pi, slot, (event) => {
		if (event.aborted) slot.stopped = true;
	});

	let compacting = false;

	pi.on("session_start", (event) => {
		compacting = false;

		// A reload keeps the session and its stopped state; any other start is another session or a fresh process.
		if (event.reason !== "reload") slot.stopped = false;
	});

	pi.on("agent_start", () => {
		slot.runs = (slot.runs ?? 0) + 1;
	});

	pi.on("input", (event) => {
		// A prompt the runtime sends itself (`sendUserMessage`) is not the operator taking the session back.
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

			// Idle while the run is unsettled: a wake now would start a run after the settle, even after an Escape.
			if (ctx.isIdle()) return "held";
			const signal = ctx.signal;

			if (signal !== undefined) return signal.aborted ? "held" : "running";

			return durableTurnEnabled(ctx.mode) && durableTurnHolding() ? "running" : "held";
		},
		stopped: () => slot.stopped === true,
		runs: () => slot.runs ?? 0,
	};
}
