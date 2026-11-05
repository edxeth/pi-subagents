import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import type { JsonObject } from "../session/session-json.ts";

/**
 * The deadline on Pi's native recovery from a context overflow. Pi compacts
 * and retries after the extension `agent_end` handlers, so the child does not
 * nudge; it fails the run when no retried overflow compaction starts within
 * the grace, or when one aborts or does not finish within its own window, so
 * an auto-exit child does not stay open forever.
 */
const NO_COMPACTION_GRACE_MS = 180_000;

const COMPACTION_TIMEOUT_MS = 180_000;

type ShutdownContext = { shutdown: () => void };

export interface PiNativeRecoveryDeps {
	writeExitSignal: (payload: JsonObject) => "accepted" | "owned" | "no-session";
	requestShutdown: (ctx: ShutdownContext) => void;
	getOutputTokens: () => number;
}

export interface PiNativeRecovery {
	/** Wait for Pi's compact-and-retry of this overflow error; replaces any earlier wait. */
	defer(errorInfo: { errorMessage: string; stopReason: "error" }, ctx: ShutdownContext): void;
	/** Drop the wait: the run recovered, ended another way, or the operator owns it. */
	cancel(): void;
}

type PendingPiRecovery = {
	token: number;
	errorMessage: string;
	stopReason: "error";
	ctx: ShutdownContext;
	timer?: ReturnType<typeof setTimeout>;
};

export function installPiNativeRecovery(pi: ExtensionAPI, deps: PiNativeRecoveryDeps): PiNativeRecovery {
	let pending: PendingPiRecovery | null = null;
	let generation = 0;

	function cancel() {
		generation++;

		if (pending?.timer) clearTimeout(pending.timer);
		pending = null;
	}

	function fail(token: number) {
		const current = pending;

		if (!current || current.token !== token) return;
		pending = null;
		deps.writeExitSignal({
			type: "error",
			errorMessage: current.errorMessage,
			stopReason: current.stopReason,
			outputTokens: deps.getOutputTokens(),
		});
		deps.requestShutdown(current.ctx);
	}

	function armFailureTimer(current: PendingPiRecovery, delayMs: number) {
		const token = current.token;

		if (current.timer) clearTimeout(current.timer);
		const timer = setTimeout(() => fail(token), delayMs);
		timer.unref?.();
		current.timer = timer;
	}

	pi.on("session_before_compact", (event) => {
		const current = pending;

		if (!current) return;

		if (event.reason !== "overflow" || !event.willRetry) return;
		armFailureTimer(current, COMPACTION_TIMEOUT_MS);
		event.signal.addEventListener("abort", () => fail(current.token), { once: true });
	});

	pi.on("session_compact", (event) => {
		if (!pending) return;

		if (event.reason !== "overflow" || !event.willRetry) return;
		cancel();
	});

	return {
		defer(errorInfo, ctx) {
			cancel();
			const current: PendingPiRecovery = { token: generation, ...errorInfo, ctx };

			pending = current;
			armFailureTimer(current, NO_COMPACTION_GRACE_MS);
		},
		cancel,
	};
}
