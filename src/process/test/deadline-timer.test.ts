import type { TestContext } from "node:test";
import { assert, describe, it } from "../../../test/support/index.ts";
import { armDeadline } from "../deadline-timer.ts";

const MINUTE = 60_000;

const START = 1_000_000;

// WARNING: mock.timers moves its own Date together with its timers, and a sleeping computer does not: only the time of day goes on.
function sleepingComputer(t: TestContext) {
	let now = START;

	t.mock.timers.enable({ apis: ["setTimeout"] });

	return {
		now: () => now,
		run(ms: number) {
			for (let step = 0; step < ms; step += 1) {
				now += 1;
				t.mock.timers.tick(1);
			}
		},
		sleep(ms: number) {
			now += ms;
		},
	};
}

void describe("a deadline of the time of day", () => {
	void it("comes at its instant, and not before", (t) => {
		const computer = sleepingComputer(t);
		let due = 0;

		armDeadline(START + MINUTE, () => (due += 1), false, computer.now);
		computer.run(MINUTE - 1);
		assert.equal(due, 0);
		computer.run(1);
		assert.equal(due, 1);
	});

	void it("comes within 15 s after the computer slept past it", (t) => {
		const computer = sleepingComputer(t);
		let due = 0;

		armDeadline(START + 10 * MINUTE, () => (due += 1), false, computer.now);
		computer.run(1000);
		computer.sleep(60 * MINUTE);
		computer.run(15_000);
		assert.equal(due, 1);
	});
});
