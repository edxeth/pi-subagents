import type { TestContext } from "node:test";

const STEP_MS = 25;

export function mockWatchClock(t: TestContext) {
	t.mock.timers.enable({ apis: ["setTimeout", "setInterval", "Date"], now: 1_000_000 });

	const advance = async (ms: number, done = () => false) => {
		for (let elapsed = 0; elapsed < ms && !done(); elapsed += STEP_MS) {
			t.mock.timers.tick(STEP_MS);
			// oxlint-disable-next-line eslint/no-await-in-loop -- Each step must let the promise callbacks it released run first.
			await new Promise((resolve) => setImmediate(resolve));
		}
	};

	return {
		advance: (ms: number) => advance(ms),
		async until(condition: () => boolean, withinMs: number, what: string) {
			await advance(withinMs, condition);

			if (!condition()) throw new Error(`${what} did not happen within ${withinMs} ms of the mocked clock`);
		},
		async settle<T>(promise: Promise<T>, withinMs: number, what: string) {
			let settled = false;

			const end = () => {
				settled = true;
			};

			promise.then(end, end);
			await new Promise((resolve) => setImmediate(resolve));
			await advance(withinMs, () => settled);

			if (!settled) throw new Error(`${what} did not settle within ${withinMs} ms of the mocked clock`);

			return promise;
		},
	};
}
