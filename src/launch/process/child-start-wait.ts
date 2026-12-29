import type { EventEmitter } from "node:events";

const START_HOLD_MS = 1000;

// WARNING: a hosted child reports its start from timers that do not hold the event loop; without this hold a pi -p parent exits here.
export function untilChildSpawns(child: EventEmitter) {
	return new Promise<void>((resolve, reject) => {
		const hold = setInterval(() => undefined, START_HOLD_MS);

		const settle = () => {
			clearInterval(hold);
			child.off("spawn", onSpawn);
			child.off("error", onError);
		};

		const onSpawn = () => {
			settle();
			resolve();
		};

		const onError = (error: Error) => {
			settle();
			reject(error);
		};

		child.once("spawn", onSpawn);
		child.once("error", onError);
	});
}
