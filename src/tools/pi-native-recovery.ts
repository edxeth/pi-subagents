import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { JsonObject } from "../session/session-json.ts";

/**
 * The deadline on Pi's native recovery from a context overflow. Pi compacts
 * and retries after the extension `agent_end` handlers, so the child does not
 * nudge; it fails the run when no retried overflow compaction starts within
 * the grace, or when one does not finish within its own window, so an
 * auto-exit child does not stay open forever. An abort of that compaction's
 * signal goes to the caller's takeover decision: an operator takeover in a
 * pane, a failure in a background child.
 */
const NO_COMPACTION_GRACE_MS = 180_000;

const COMPACTION_TIMEOUT_MS = 180_000;

type ShutdownContext = { shutdown: () => void };

/**
 * Decides who owns a run whose retried overflow compaction was aborted while this recovery waited for it.
 * Pi passes no abort source: Escape during the compaction calls `abortCompaction()` alone, so no aborted
 * `agent_end` or `agent_settled` follows. True: the caller took the run over and the wait is dropped.
 * False: the abort fails the run.
 */
export type CompactionAbortTakeover = (ctx: ExtensionContext) => boolean;

export interface PiNativeRecoveryDeps {
	writeExitSignal: (payload: JsonObject) => "accepted" | "owned" | "no-session";
	requestShutdown: (ctx: ShutdownContext) => void;
	getOutputTokens: () => number;
}

export interface PiNativeRecovery {
	/** Wait for Pi's compact-and-retry of this overflow error; replaces any earlier wait. */
	defer(
		errorInfo: { errorMessage: string; stopReason: "error" },
		ctx: ShutdownContext,
		takeOverAbortedCompaction: CompactionAbortTakeover,
	): void;
	/** Drop the wait: the run recovered, ended another way, or the operator owns it. */
	cancel(): void;
}

type PendingPiRecovery = {
	token: number;
	errorMessage: string;
	stopReason: "error";
	ctx: ShutdownContext;
	takeOverAbortedCompaction: CompactionAbortTakeover;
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

	function onCompactionAbort(current: PendingPiRecovery, ctx: ExtensionContext) {
		// A stale compaction, or a wait that a shutdown, a recovery or the operator already dropped.
		if (pending?.token !== current.token) return;

		if (current.takeOverAbortedCompaction(ctx)) cancel();
		else fail(current.token);
	}

	pi.on("session_before_compact", (event, ctx) => {
		const current = pending;

		if (!current) return;

		if (event.reason !== "overflow" || !event.willRetry) return;
		armFailureTimer(current, COMPACTION_TIMEOUT_MS);

		// Pi emits compaction_start, where the TUI binds Escape to the abort, before awaiting each extension's
		// session_before_compact in turn, so the signal can be aborted before this handler runs.
		if (event.signal.aborted) onCompactionAbort(current, ctx);
		else event.signal.addEventListener("abort", () => onCompactionAbort(current, ctx), { once: true });
	});

	pi.on("session_compact", (event) => {
		if (!pending) return;

		if (event.reason !== "overflow" || !event.willRetry) return;
		cancel();
	});

	return {
		defer(errorInfo, ctx, takeOverAbortedCompaction) {
			cancel();
			const current: PendingPiRecovery = { token: generation, ...errorInfo, ctx, takeOverAbortedCompaction };

			pending = current;
			armFailureTimer(current, NO_COMPACTION_GRACE_MS);
		},
		cancel,
	};
}
