import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { settledByInterrupt } from "./run-interrupt.ts";

type SteerSink = Pick<ExtensionAPI, "sendMessage">;

type SteerMessage = Parameters<SteerSink["sendMessage"]>[0];

type SteerOptions = Parameters<SteerSink["sendMessage"]>[1];

interface EscapeWatch {
	send(message: SteerMessage, options: SteerOptions): void;
}

declare global {
	var piSubagentsSteerEscapeWatchesV1: WeakMap<SteerSink, EscapeWatch> | undefined;
}

const watches = (globalThis.piSubagentsSteerEscapeWatchesV1 ??= new WeakMap());

interface SessionHolds {
	wakePending: boolean;
	heldOutsideRun: Steer[];
}

declare global {
	var piSubagentsSteerEscapeHoldsV1: SessionHolds | undefined;
}

const session = (globalThis.piSubagentsSteerEscapeHoldsV1 ??= {
	wakePending: false,
	heldOutsideRun: [],
});

declare global {
	// WARNING: shared by every loaded copy of this module, like the holds above: the child helper asks about steers that pi-subagents' own copy holds.
	var piSubagentsHeldSteersV1: Set<object> | undefined;
}

const heldInRun = (globalThis.piSubagentsHeldSteersV1 ??= new Set());

// WARNING: Pi reads idle while its agent_settled handlers run, also when one of these is about to start a turn.
export function steerStartsTurnSoon() {
	return session.wakePending || session.heldOutsideRun.length > 0 || heldInRun.size > 0;
}

// WARNING: such a message waits in the queue of the running run, which Escape clears; the other two forms are recorded without a run.
export function entersRunQueue(options: SteerOptions) {
	return options?.deliverAs !== "nextTurn" && options?.triggerTurn !== false;
}

export function sendSteerSurvivingEscape(pi: SteerSink, message: SteerMessage, options?: SteerOptions) {
	const watch = watches.get(pi);

	if (watch) watch.send(message, options);
	else pi.sendMessage(message, options);
}

export const IDLE_POLL_MS = 25;

interface Steer {
	message: SteerMessage;
	options: SteerOptions;
}

export function watchEscapeForSteers(pi: Pick<ExtensionAPI, "on" | "sendMessage">) {
	let ctx: ExtensionContext | undefined;
	let inRun = false;
	const kept: Steer[] = [];
	const held: Steer[] = [];
	let idlePoll: ReturnType<typeof setInterval> | undefined;

	const hold = (steer: Steer) => {
		held.push(steer);
		heldInRun.add(steer);
	};

	const takeHeld = () => {
		for (const steer of held) heldInRun.delete(steer);

		return held.splice(0);
	};

	const stopIdlePoll = () => {
		clearInterval(idlePoll);
		idlePoll = undefined;
	};

	const pollForIdle = () => {
		idlePoll ??= setInterval(() => {
			if (session.heldOutsideRun.length === 0) {
				stopIdlePoll();

				return;
			}

			if (!ctx?.isIdle()) return;

			stopIdlePoll();

			for (const { message, options } of session.heldOutsideRun.splice(0)) send(message, options);
		}, IDLE_POLL_MS);
		idlePoll.unref();
	};

	const send = (message: SteerMessage, options: SteerOptions) => {
		if (!ctx || ctx.mode !== "tui" || !entersRunQueue(options)) {
			pi.sendMessage(message, options);

			return;
		}

		if (ctx.isIdle() && !session.wakePending) {
			pi.sendMessage(message, options);
			session.wakePending = ctx.isIdle();

			return;
		}

		if (!inRun) {
			session.heldOutsideRun.push({ message, options });
			pollForIdle();

			return;
		}

		const signal = ctx.signal;

		if (!signal) {
			hold({ message, options });

			return;
		}

		if (signal.aborted) {
			pi.sendMessage(message, { ...options, triggerTurn: false });

			return;
		}

		kept.push({ message, options });
		pi.sendMessage(message, options);
	};

	pi.on("session_start", (event, startContext) => {
		ctx = startContext;

		if (event.reason !== "reload") {
			session.wakePending = false;
			session.heldOutsideRun.length = 0;
		} else if (session.heldOutsideRun.length > 0) pollForIdle();
	});

	pi.on("before_agent_start", () => {
		inRun = true;
		session.wakePending = false;
	});

	pi.on("agent_start", () => {
		inRun = true;

		for (const { message, options } of [...session.heldOutsideRun.splice(0), ...takeHeld()]) send(message, options);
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

		// WARNING: an interrupt aborts like Escape but the work goes on; its cleared steers must keep their turn.
		if (event.aborted && settledByInterrupt(event)) {
			for (const { message, options } of [...kept.splice(0), ...takeHeld()]) pi.sendMessage(message, options);

			return;
		}

		if (event.aborted) {
			for (const { message, options } of [...kept.splice(0), ...takeHeld()]) {
				pi.sendMessage(message, { ...options, triggerTurn: false });
			}

			return;
		}

		for (const { message, options } of takeHeld()) send(message, options);
	});

	pi.on("session_shutdown", (event) => {
		stopIdlePoll();

		const recorded =
			event.reason === "reload"
				? [...kept.splice(0), ...takeHeld()]
				: [...session.heldOutsideRun.splice(0), ...takeHeld()];

		for (const { message, options } of recorded) pi.sendMessage(message, { ...options, triggerTurn: false });
	});

	watches.set(pi, { send });
}
