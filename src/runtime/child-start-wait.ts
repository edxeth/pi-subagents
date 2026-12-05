import type { EventEmitter } from "node:events";

const START_HOLD_MS = 1000;

function ignoreLateError() {}

function abortReason(signal: AbortSignal) {
	return signal.reason instanceof Error ? signal.reason : new Error("The wait for the child's start was aborted.");
}

// WARNING: a hosted child reports its start from timers that do not hold the event loop; without this hold a pi -p parent exits here.
export function untilChildSpawns(child: EventEmitter, signal?: AbortSignal) {
	return new Promise<void>((resolve, reject) => {
		const hold = setInterval(() => undefined, START_HOLD_MS);

		const settle = () => {
			clearInterval(hold);
			child.off("spawn", onSpawn);
			child.off("error", onError);
			signal?.removeEventListener("abort", onAbort);
		};

		const onSpawn = () => {
			settle();
			resolve();
		};

		const onError = (error: Error) => {
			settle();
			reject(error);
		};

		// WARNING: the caller stops the child after an abort, and a failed stop emits "error": without a listener that crashes the parent.
		const onAbort = () => {
			child.on("error", ignoreLateError);
			settle();
			reject(signal ? abortReason(signal) : new Error("The wait for the child's start was aborted."));
		};

		child.once("spawn", onSpawn);
		child.once("error", onError);

		if (signal?.aborted) onAbort();
		else signal?.addEventListener("abort", onAbort, { once: true });
	});
}
