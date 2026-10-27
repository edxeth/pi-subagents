import type { AgentSettledEvent, ExtensionAPI } from "@earendil-works/pi-coding-agent";

/**
 * Whether the session's run has started and not yet settled for one consumer
 * (a sender that can wake the session), kept across `/reload`, and whether
 * the runtime asking still serves the session.
 *
 * Pi 1.4.0 marks a run inactive before it awaits the `agent_settled` handlers
 * (`core/agent-session.js`, `_emitAgentSettled`), so `ctx.isIdle()` is
 * already true while an earlier extension's settle handler waits, and
 * `agent_settled` has not yet told the consumer whether the run was aborted
 * (the operator's Escape). A custom message sent with `triggerTurn: true` in
 * that interval starts a run once the handlers finish (`sendCustomMessage`
 * defers the start while `agent_settled` is emitted), so it would restart a
 * run the operator just stopped. A consumer therefore waits until
 * `unsettled()` is false, and then reads its stopped state.
 *
 * Each consumer has its own gate: the settle reaches consumers one by one, in
 * load order, with other extensions' awaited handlers in between, so a gate
 * shared by two consumers would be released by the first before the second
 * has seen the abort. The consumer's `settled` callback (its stop latch) and
 * the release of its gate run in the same synchronous step, so no timer can
 * see the gate released before the latch is set.
 *
 * `/reload` is allowed in the settle interval (the TUI refuses it only while
 * Pi streams or compacts) and replaces this package's runtime, so the gate
 * lives in the consumer's `globalThis` slot, which both runtimes share. Pi
 * snapshots the handler list of each emit (`core/extensions/runner.js`,
 * `snapshotEventHandlers`): the settle that was in flight during the reload
 * still runs the replaced runtime's handler, which sets the latch and
 * releases the gate; the new runtime's handlers see the next run. The
 * replaced runtime is fenced: `current()` is false from its
 * `session_shutdown` on, so its late handlers keep state and do nothing else.
 * A session start other than a reload (startup, new, resume, fork) releases
 * the gate: that session has no run in flight.
 *
 * The gate belongs to the session the runtime serves, by its session id
 * (`sessionManager.getSessionId()`, which a session without a file has too,
 * and which `/reload` keeps): one process can host two sessions (an SDK
 * host, or a test that runs a parent and its child in one process), and one
 * session's start or settle must not open another session's gate. The id is
 * read once at `session_start`, because the replaced runtime's context is no
 * longer valid when its late settle handler runs.
 *
 * The gate is the optional `unsettledSessions` field of the consumer's
 * versioned slot. A runtime of an older version of this package does not
 * write it, so a reload from such a version during a settle starts from
 * "settled" and keeps the old gap for that one reload. Revisit when a slot's shape changes: put
 * the new shape under a new key and keep reading the old one, or the gap
 * returns for every reload across the change.
 *
 * Typebox-free: it runs in the child extension graph (the message receiver).
 */

/** The part of a consumer's reload slot this module owns. */
export interface UnsettledRunSlot {
	/** The ids of the sessions whose `agent_start` was seen and whose `agent_settled` has not reached this consumer yet. */
	unsettledSessions?: Set<string>;
}

export interface UnsettledRun {
	/** From `agent_start` until `agent_settled` reaches this consumer, in this runtime or the one it replaced. */
	unsettled(): boolean;
	/** This runtime serves the session: from its `session_start` until its `session_shutdown`. */
	current(): boolean;
}

/**
 * Track the session's unsettled run for one consumer in one runtime. `settled`
 * records what the consumer keeps from the settle (its stop latch); it runs
 * just before the gate opens, in the same handler. Call this before
 * registering the handlers that read the gate.
 */
export function trackUnsettledRun(
	pi: ExtensionAPI,
	slot: UnsettledRunSlot,
	settled: (event: AgentSettledEvent) => void,
): UnsettledRun {
	let current = false;
	/** The session this runtime serves, from its `session_start`. */
	let session: string | undefined;
	const unsettled = () => (slot.unsettledSessions ??= new Set());

	pi.on("session_start", (event, ctx) => {
		current = true;
		session = ctx.sessionManager.getSessionId();

		if (event.reason !== "reload") unsettled().delete(session);
	});
	pi.on("session_shutdown", () => {
		current = false;
	});
	pi.on("agent_start", () => {
		if (session !== undefined) unsettled().add(session);
	});
	pi.on("agent_settled", (event) => {
		settled(event);

		if (session !== undefined) unsettled().delete(session);
	});

	return { unsettled: () => session !== undefined && unsettled().has(session), current: () => current };
}
