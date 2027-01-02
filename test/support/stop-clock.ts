import type { TestContext } from "node:test";
import { stopAllJobs } from "../../src/jobs/background-jobs.ts";
import { eventually } from "./job-waits.ts";

export const STOP_POLL_MS = 25;

interface StopClock {
	tick: (ms: number) => void;
	runUntilSettled: <T>(stopping: Promise<T>) => Promise<T>;
}

export function onStopClock(body: (clock: StopClock) => Promise<void>) {
	return async (t: TestContext) => {
		const tick = (ms: number) => t.mock.timers.tick(ms);

		const clock: StopClock = {
			tick,
			async runUntilSettled(stopping) {
				let settled = false;

				const noted = stopping.finally(() => {
					settled = true;
				});

				await eventually(() => {
					if (!settled) tick(STOP_POLL_MS);

					return settled;
				}, "the stop to settle");

				return noted;
			},
		};

		t.mock.timers.enable({ apis: ["setTimeout"] });

		try {
			await body(clock);
		} finally {
			await clock.runUntilSettled(stopAllJobs());
			t.mock.timers.reset();
		}
	};
}
