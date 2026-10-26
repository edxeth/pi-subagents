import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";

/**
 * A steer the runtime sends to a running session survives the user's Escape.
 *
 * Pi queues a steer that arrives while the agent streams and injects it at the
 * next tool boundary. In the TUI, Escape (and every other run abort there)
 * first clears those queues and then aborts the run
 * (`InteractiveMode.restoreQueuedMessagesToEditor({ abort: true })` →
 * `AgentSession.clearQueue()` → `agent.clearAllQueues()`, Pi 1.4.0), so a
 * queued custom message is dropped without a trace. While a run is active:
 *
 * - While the run starts and this module has not seen its `before_agent_start`
 *   (Pi marks the session busy before it compacts and runs those handlers in
 *   extension load order), the steer is sent with `triggerTurn: false`: Pi
 *   holds it outside the queues Escape clears and records it ahead of the run's
 *   starting messages, so the model reads it in that run and an abort keeps it.
 * - Inside an agent loop (the run's abort signal exists and is not aborted),
 *   a steer goes to Pi and is kept here until the session takes it into the
 *   transcript (`message_start`).
 * - Inside an agent loop that is being stopped (aborted signal), Pi's queue was
 *   already cleared, so the steer is sent with `triggerTurn: false`: Pi appends
 *   it when the stopped run ends.
 * - Between agent loops (before the first loop, during retries, compaction or
 *   an `agent_before_settle` handler), Pi exposes no signal, so an abort there
 *   cannot be seen. The steer is held here, and Pi gets no copy yet: the next
 *   loop's `agent_start` sends it as above, or the settle records it.
 *
 * When the run settles as aborted, kept and held steers are recorded with
 * `triggerTurn: false`: once, after the stopped run, without starting the run
 * the user just stopped. When it settles normally, held steers are sent as
 * given, so they start a run as for an idle session.
 *
 * Pi is also busy without a run during a manual compaction or a tree
 * navigation. A steer sent there starts a run in Pi, as for an idle session, and
 * Escape cannot clear it, so it goes to Pi unchanged. The module knows these
 * phases from Pi's events: a manual compaction from `session_before_compact` to
 * `session_compact` or `session_compact_failed`, a tree navigation from
 * `session_before_tree` to `session_tree`. A navigation that is cancelled or
 * fails emits no end event, so the next `agent_settled` also ends it; until
 * then, a run that starts is protected only once this module sees its
 * `before_agent_start`. A steer that arrives while an earlier-loaded extension
 * still handles `session_before_compact` or `session_before_tree` is taken for
 * a starting run: it is recorded, without waking the parent.
 *
 * Print and RPC aborts do not clear Pi's queues, so a queued steer still
 * reaches the next run there; the module acts only in the TUI. (An RPC client
 * that calls `clear_queue` drops them on purpose.)
 */

type SteerSink = Pick<ExtensionAPI, "sendMessage">;

type SteerMessage = Parameters<SteerSink["sendMessage"]>[0];

type SteerOptions = Parameters<SteerSink["sendMessage"]>[1];

/** How one runtime sends a steer while it watches its session's runs. */
interface EscapeWatch {
	send(message: SteerMessage, options: SteerOptions): void;
}

declare global {
	/** Kept across module evaluations like `piSubagentsParentDeliveryV1`: a sink from before a /reload sends through the new runtime's watch. */
	var piSubagentsSteerEscapeWatchesV1: WeakMap<SteerSink, EscapeWatch> | undefined;
}

const watches = (globalThis.piSubagentsSteerEscapeWatchesV1 ??= new WeakMap());

/** Pi puts these in the queues that Escape clears: every custom message except `nextTurn` and `triggerTurn: false`. */
function entersClearableQueue(options: SteerOptions): boolean {
	return options?.deliverAs !== "nextTurn" && options?.triggerTurn !== false;
}

/** Send `message` through `pi`; when `pi`'s runtime watches its runs, the message survives an Escape that stops the run. */
export function sendSteerSurvivingEscape(pi: SteerSink, message: SteerMessage, options?: SteerOptions): void {
	const watch = watches.get(pi);

	if (watch) watch.send(message, options);
	else pi.sendMessage(message, options);
}

/** A message and its send options. */
interface Steer {
	message: SteerMessage;
	options: SteerOptions;
}

/** Watch the session's runs so that steers sent through `sendSteerSurvivingEscape(pi, ...)` survive Escape. Call once at extension load. */
export function watchEscapeForSteers(pi: Pick<ExtensionAPI, "on" | "sendMessage">): void {
	let ctx: ExtensionContext | undefined;
	/** From `before_agent_start` to `agent_settled`: Pi's queue can take a steer and Escape can clear it. */
	let inRun = false;
	/** A manual compaction is running: Pi is busy without a run. */
	let compacting = false;
	/** A tree navigation is running: Pi is busy without a run. */
	let navigatingTree = false;
	/** Steers in Pi's queue, waiting for the session to take them. */
	const kept: Steer[] = [];
	/** Steers that arrived between agent loops; Pi has no copy of them. */
	const held: Steer[] = [];

	const send = (message: SteerMessage, options: SteerOptions) => {
		if (!ctx || ctx.mode !== "tui" || !entersClearableQueue(options)) {
			pi.sendMessage(message, options);

			return;
		}

		// An idle session starts a run with the message (or, while it emits
		// `agent_settled`, defers that start), so the message is never queued.
		if (ctx.isIdle()) {
			pi.sendMessage(message, options);

			return;
		}

		if (!inRun) {
			// Busy before this module saw the run start: a run whose earlier
			// handlers still run (Pi records the message ahead of the run's
			// starting messages), unless Pi announced a phase without a run.
			pi.sendMessage(message, compacting || navigatingTree ? options : { ...options, triggerTurn: false });

			return;
		}

		const signal = ctx.signal;

		if (!signal) {
			held.push({ message, options });

			return;
		}

		if (signal.aborted) {
			// Pi appends it when the stopped run ends.
			pi.sendMessage(message, { ...options, triggerTurn: false });

			return;
		}

		kept.push({ message, options });
		pi.sendMessage(message, options);
	};

	pi.on("session_start", (_event, startContext) => {
		ctx = startContext;
	});

	pi.on("before_agent_start", () => {
		inRun = true;
	});

	pi.on("session_before_compact", (event) => {
		if (event.reason === "manual") compacting = true;
	});

	pi.on("session_compact", (event) => {
		if (event.reason === "manual") compacting = false;
	});

	pi.on("session_compact_failed", (event) => {
		if (event.reason === "manual") compacting = false;
	});

	pi.on("session_before_tree", () => {
		navigatingTree = true;
	});

	pi.on("session_tree", () => {
		navigatingTree = false;
	});

	pi.on("agent_start", () => {
		inRun = true;

		for (const { message, options } of held.splice(0)) send(message, options);
	});

	pi.on("message_start", (event) => {
		const started = event.message;

		if (started.role !== "custom") return;

		const index = kept.findIndex(
			({ message }) =>
				message.customType === started.customType &&
				message.content === started.content &&
				message.details === started.details,
		);

		if (index !== -1) kept.splice(index, 1);
	});

	pi.on("agent_settled", (event) => {
		inRun = false;
		navigatingTree = false;

		if (event.aborted) {
			for (const { message, options } of [...kept.splice(0), ...held.splice(0)]) {
				pi.sendMessage(message, { ...options, triggerTurn: false });
			}

			return;
		}

		for (const { message, options } of held.splice(0)) pi.sendMessage(message, options);
	});

	watches.set(pi, { send });
}
