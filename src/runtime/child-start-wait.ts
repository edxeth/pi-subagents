import { type EventEmitter, once } from "node:events";
import type { RunningSubagent } from "../types.ts";

const START_HOLD_MS = 1000;

interface ChildStartWaitOptions {
	signal?: AbortSignal | undefined;
	detachable?: Pick<RunningSubagent, "detachWatch"> | undefined;
}

// WARNING: a hosted child reports its start from timers that do not hold the event loop; without this hold a pi -p parent exits here.
export async function untilChildSpawns(child: EventEmitter, options: ChildStartWaitOptions = {}) {
	const hold = setInterval(() => undefined, START_HOLD_MS);
	const release = () => clearInterval(hold);
	const { detachable } = options;

	if (detachable && !detachable.detachWatch) detachable.detachWatch = release;

	try {
		await once(child, "spawn", options.signal ? { signal: options.signal } : {});
	} finally {
		release();

		if (detachable?.detachWatch === release) detachable.detachWatch = undefined;
	}
}
