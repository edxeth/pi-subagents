import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { interruptPending } from "../messaging/run-interrupt.ts";
import type { ExitSignal, RunError, ShutdownContext } from "./exit-signal.ts";

const NO_COMPACTION_GRACE_MS = 180_000;

const COMPACTION_TIMEOUT_MS = 180_000;

export type CompactionAbortTakeover = (ctx: ExtensionContext) => boolean;

interface PiNativeRecovery {
	defer(error: RunError, ctx: ShutdownContext, takeOverAbortedCompaction: CompactionAbortTakeover): void;
	cancel(): void;
}

interface PendingPiRecovery {
	error: RunError;
	ctx: ShutdownContext;
	takeOverAbortedCompaction: CompactionAbortTakeover;
	timer?: ReturnType<typeof setTimeout>;
}

export function installPiNativeRecovery(pi: ExtensionAPI, fail: ExitSignal["fail"]) {
	let pending: PendingPiRecovery | undefined;

	function cancel() {
		clearTimeout(pending?.timer);
		pending = undefined;
	}

	function giveUp({ ctx, error }: PendingPiRecovery) {
		cancel();
		fail(ctx, error);
	}

	function armFailureTimer(current: PendingPiRecovery, delayMs: number) {
		clearTimeout(current.timer);
		current.timer = setTimeout(() => giveUp(current), delayMs);
		current.timer.unref();
	}

	function onCompactionAbort(current: PendingPiRecovery, ctx: ExtensionContext) {
		if (pending !== current) return;

		// WARNING: an abort by the parent or by the child's own limit starts the next run itself; it is neither the operator's nor a failure.
		if (interruptPending()) {
			cancel();

			return;
		}

		if (current.takeOverAbortedCompaction(ctx)) cancel();
		else giveUp(current);
	}

	pi.on("session_before_compact", (event, ctx) => {
		const current = pending;

		if (!current || event.reason !== "overflow" || !event.willRetry) return;
		armFailureTimer(current, COMPACTION_TIMEOUT_MS);

		// WARNING: Escape can abort the compaction before this handler runs; keep this check.
		if (event.signal.aborted) onCompactionAbort(current, ctx);
		else event.signal.addEventListener("abort", () => onCompactionAbort(current, ctx), { once: true });
	});

	pi.on("session_compact", (event) => {
		if (event.reason === "overflow" && event.willRetry) cancel();
	});

	return {
		defer(error, ctx, takeOverAbortedCompaction) {
			cancel();
			pending = { error, ctx, takeOverAbortedCompaction };
			armFailureTimer(pending, NO_COMPACTION_GRACE_MS);
		},
		cancel,
	} satisfies PiNativeRecovery;
}
