import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";

/**
 * A steer the runtime sends to a running session survives the user's Escape.
 *
 * Pi queues a steer that arrives while the agent streams and injects it at the
 * next tool boundary. In the TUI, Escape (and every other run abort there)
 * first clears those queues and then aborts the run
 * (`InteractiveMode.restoreQueuedMessagesToEditor({ abort: true })` →
 * `AgentSession.clearQueue()` → `agent.clearAllQueues()`, Pi 1.4.0), so a
 * queued custom message is dropped without a trace. This module keeps each
 * steer it sends while the session runs until the session takes it into the
 * transcript (`message_start`). When the run settles as aborted, the steers
 * still kept are recorded with `triggerTurn: false`: they reach the transcript
 * once, after the stopped run, and do not start the run the user just stopped.
 * A steer sent while the run is already being stopped is recorded the same way
 * at once, because Pi's queue was cleared before it arrived and would otherwise
 * hold it for the next run.
 *
 * Print and RPC aborts do not clear Pi's queues, so a kept steer still reaches
 * the next run there; the module acts only in the TUI. (An RPC client that
 * calls `clear_queue` drops them on purpose.)
 *
 * Residual: an abort requested between two agent loops (for example during an
 * `agent_before_settle` handler) leaves no aborted signal to read, so a steer
 * sent in that window after the abort is kept, recorded at settle, and also
 * stays in Pi's queue for the next run.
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

/** Watch the session's runs so that steers sent through `sendSteerSurvivingEscape(pi, ...)` survive Escape. Call once at extension load. */
export function watchEscapeForSteers(pi: Pick<ExtensionAPI, "on" | "sendMessage">): void {
	let ctx: ExtensionContext | undefined;
	/** Steers waiting in Pi's queue for the session to take them. */
	const kept: Array<{ message: SteerMessage; options: SteerOptions }> = [];

	pi.on("session_start", (_event, startContext) => {
		ctx = startContext;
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
		if (!event.aborted) return;

		for (const { message, options } of kept.splice(0)) pi.sendMessage(message, { ...options, triggerTurn: false });
	});

	watches.set(pi, {
		send(message, options) {
			// An idle session starts a run with the message (or, while it emits
			// `agent_settled`, defers that start), so the message is never queued.
			if (!ctx || ctx.mode !== "tui" || !entersClearableQueue(options) || ctx.isIdle()) {
				pi.sendMessage(message, options);

				return;
			}

			// The signal stays aborted until the stopped run's last loop ends, after
			// `agent_end` handlers ran; from there to `agent_settled` only microtasks run.
			if (ctx.signal?.aborted) {
				// Pi appends it when the stopped run ends.
				pi.sendMessage(message, { ...options, triggerTurn: false });

				return;
			}

			kept.push({ message, options });
			pi.sendMessage(message, options);
		},
	});
}
