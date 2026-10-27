import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

/**
 * Whether the session's run has started and not yet settled, kept across
 * `/reload`, and whether the runtime asking still serves the session.
 *
 * Pi 1.4.0 marks a run inactive before it awaits the `agent_settled` handlers
 * (`core/agent-session.js`, `_emitAgentSettled`), so `ctx.isIdle()` is
 * already true while an earlier extension's settle handler waits, and
 * `agent_settled` has not yet told this package whether the run was aborted
 * (the operator's Escape). A custom message sent with `triggerTurn: true` in
 * that interval starts a run once the handlers finish (`sendCustomMessage`
 * defers the start while `agent_settled` is emitted), so it would restart a
 * run the operator just stopped. A sender that can wake the session therefore
 * waits until `unsettled()` is false, and then reads its stopped state.
 *
 * `/reload` is allowed in that interval (the TUI refuses it only while Pi
 * streams or compacts) and replaces this package's runtime, so the state
 * lives in a `globalThis` slot both runtimes share. Pi snapshots the handler
 * list of each emit (`core/extensions/runner.js`, `snapshotEventHandlers`):
 * the settle that was in flight during the reload still runs the replaced
 * runtime's handlers, which clear the slot; the new runtime's handlers see the
 * next run. The replaced runtime is fenced: `current()` is false from its
 * `session_shutdown` on, so its late handlers keep state and do nothing else.
 * A session start other than a reload (startup, new, resume, fork) clears the
 * slot: that session has no run in flight.
 *
 * The slot shape is `{ unsettled: boolean }` under a versioned key. A runtime
 * of an older version of this package does not write it, so a reload from
 * such a version during a settle starts from "settled" and keeps the old gap
 * for that one reload. Revisit when the shape changes: put the new shape under
 * a new key and keep reading the old one, or the gap returns for every reload
 * across the change.
 *
 * Typebox-free: it runs in the child extension graph (the message receiver).
 */

interface UnsettledRunSlot {
	/** `agent_start` was seen and its `agent_settled` has not reached this package yet. */
	unsettled: boolean;
}

declare global {
	/** Versioned like `piSubagentsParentDeliveryV1`: the runtimes before and after a reload share it. */
	var piSubagentsUnsettledRunV1: UnsettledRunSlot | undefined;
}

/** Read on every use, so a test can start from a fresh slot. */
function slot(): UnsettledRunSlot {
	return (globalThis.piSubagentsUnsettledRunV1 ??= { unsettled: false });
}

export interface UnsettledRun {
	/** From `agent_start` until `agent_settled` reaches this package, in this runtime or the one it replaced. */
	unsettled(): boolean;
	/** This runtime serves the session: from its `session_start` until its `session_shutdown`. */
	current(): boolean;
}

/** Track the session's unsettled run for one runtime; call it before registering the handlers that read it. */
export function trackUnsettledRun(pi: ExtensionAPI): UnsettledRun {
	let current = false;

	pi.on("session_start", (event) => {
		current = true;

		if (event.reason !== "reload") slot().unsettled = false;
	});
	pi.on("session_shutdown", () => {
		current = false;
	});
	pi.on("agent_start", () => {
		slot().unsettled = true;
	});
	pi.on("agent_settled", () => {
		slot().unsettled = false;
	});

	return { unsettled: () => slot().unsettled, current: () => current };
}
