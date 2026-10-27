import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";

/**
 * A steer the runtime sends to a running session survives the user's Escape.
 *
 * Pi queues a steer that arrives while the agent streams and injects it at the
 * next tool boundary. In the TUI, Escape (and every other run abort there)
 * first clears those queues and then aborts the run
 * (`InteractiveMode.restoreQueuedMessagesToEditor({ abort: true })` →
 * `AgentSession.clearQueue()` → `agent.clearAllQueues()`, Pi 1.4.0), so a
 * queued custom message is dropped without a trace.
 *
 * While the session is busy and this module has not seen a run start
 * (`before_agent_start`), the session may be starting a run (Pi marks it busy
 * before it compacts and runs those handlers in extension load order) or busy
 * without one (a manual compaction or a tree navigation). Extensions cannot
 * tell these apart, so the steer is held here and Pi gets no copy yet. The hold
 * ends on positive evidence: the run's `agent_start` sends it as below, or the
 * session is seen idle (polled while the hold lasts) and the steer is sent as
 * given, so it wakes the parent on the branch that is active by then. The run's
 * `before_agent_start` does not end it: an Escape pressed while earlier handlers
 * ran shows only from `agent_start` on, where Pi aborts the new loop at once.
 *
 * A release that sends held steers as given (`agent_start`, the idle poll, a
 * normal settle) passes them one at a time through the same checks as a new
 * steer, never as one batch, and at most one steer wakes the session. A wake
 * from an idle session marks it busy at once, before its run reaches
 * `before_agent_start`. While Pi emits `agent_settled` the session stays idle,
 * and Pi defers each wake to after the settle, so this module counts a wake as
 * pending until a run's `before_agent_start`. Either way the next steers are
 * held until that run's `agent_start`: they join the woken run, or are recorded
 * without a turn when Escape stopped it. They neither enter a queue that an
 * Escape during the run's start would clear, nor start a run of their own after
 * that Escape.
 *
 * While a run is active:
 *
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
 * given, so the first wakes the session as for an idle one and the rest join
 * that run. If an earlier `agent_settled` handler made the session busy again
 * (a manual compaction), they wait outside a run as above. When the session
 * shuts down (quit, reload, new, resume, fork) with steers still held, they are
 * recorded with `triggerTurn: false`, so none is lost.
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

/** How often a hold outside a run checks whether the session became idle. */
const IDLE_POLL_MS = 25;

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
	/** Steers in Pi's queue, waiting for the session to take them. */
	const kept: Steer[] = [];
	/** Steers that arrived between the agent loops of a run this module saw start; Pi has no copy of them. */
	const held: Steer[] = [];
	/** Steers that arrived while busy before this module saw a run start; Pi has no copy of them. */
	const heldOutsideRun: Steer[] = [];
	/**
	 * A wake was sent while the session stayed idle (Pi defers wakes sent while it emits `agent_settled`) and no run
	 * has started since. If that wake's run never reaches `before_agent_start` (its preparation fails), later steers
	 * stay held until the next run starts or the session shuts down.
	 */
	let wakePending = false;
	/** Checks for an idle session while `heldOutsideRun` has steers. */
	let idlePoll: ReturnType<typeof setInterval> | undefined;

	const stopIdlePoll = () => {
		clearInterval(idlePoll);
		idlePoll = undefined;
	};

	/**
	 * A run's `agent_start` or an idle session ends a hold outside a run. Nothing
	 * else marks the end of a compaction or a tree navigation for every
	 * extension load order, or of a navigation that is cancelled or fails.
	 */
	const pollForIdle = () => {
		idlePoll ??= setInterval(() => {
			if (heldOutsideRun.length === 0) {
				stopIdlePoll();

				return;
			}

			if (!ctx?.isIdle()) return;

			stopIdlePoll();

			for (const { message, options } of heldOutsideRun.splice(0)) send(message, options);
		}, IDLE_POLL_MS);
		// The poll must not keep the process alive.
		idlePoll.unref();
	};

	const send = (message: SteerMessage, options: SteerOptions) => {
		if (!ctx || ctx.mode !== "tui" || !entersClearableQueue(options)) {
			pi.sendMessage(message, options);

			return;
		}

		// An idle session starts a run with the message (or, while it emits
		// `agent_settled`, defers that start), so the message is never queued.
		if (ctx.isIdle() && !wakePending) {
			pi.sendMessage(message, options);
			wakePending = ctx.isIdle();

			return;
		}

		if (!inRun) {
			heldOutsideRun.push({ message, options });
			pollForIdle();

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
		wakePending = false;
	});

	pi.on("agent_start", () => {
		inRun = true;

		for (const { message, options } of [...heldOutsideRun.splice(0), ...held.splice(0)]) send(message, options);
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

		if (event.aborted) {
			for (const { message, options } of [...kept.splice(0), ...held.splice(0)]) {
				pi.sendMessage(message, { ...options, triggerTurn: false });
			}

			return;
		}

		for (const { message, options } of held.splice(0)) send(message, options);
	});

	pi.on("session_shutdown", () => {
		stopIdlePoll();

		for (const { message, options } of [...heldOutsideRun.splice(0), ...held.splice(0)]) {
			pi.sendMessage(message, { ...options, triggerTurn: false });
		}
	});

	watches.set(pi, { send });
}
