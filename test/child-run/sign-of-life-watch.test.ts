import { waitForSubagent } from "../../src/child-run/wait-result.ts";
import { buildCompletedSubagentResult } from "../../src/child-run/state.ts";
import { readSubagentTimeoutSidecar } from "../../src/child-run/timeout/timeout-sidecar.ts";
import { writeAnswerWaitSidecar } from "../../src/messaging/questions/answer-wait-sidecar.ts";
import { CHILD_MODES, watchLimitedChild } from "../support/limited-child.ts";
import { detailsOf, textOf } from "../support/report-details.ts";
import { resetSubagentState, setRunningSubagent } from "../support/running-subagents.ts";
import { afterEach, assert, describe, it } from "../support/index.ts";

const SIGN_DUE_AFTER_S = 10 + 0.2 * 10;

const FROZEN_STOP_AFTER_S = SIGN_DUE_AFTER_S + 10;

const CHILD_CLOCK_STEP_S = 15;

const IDLE_TEN = { timeoutBudget: { idleTimeoutSeconds: 10 } };

for (const mode of CHILD_MODES) {
	void describe(`the parent's watchdog over a ${mode} child's signs of life (ADR 0012)`, () => {
		afterEach(resetSubagentState);

		void it("marks a child whose sign of life is overdue without stopping it, and a late sign moves the stop", async (t) => {
			const child = watchLimitedChild(t, mode, IDLE_TEN);

			await child.runUntil(SIGN_DUE_AFTER_S - 0.1);
			assert.equal(child.running.signOfLifeMissingSince, undefined);
			await child.runUntil(SIGN_DUE_AFTER_S + 0.1);
			assert.equal(child.running.signOfLifeMissingSince, child.running.startTime);

			await child.runUntil(15);
			assert.deepEqual(child.stopSeconds, [], "an overdue sign of life stops nothing");
			child.signOfLife();
			await child.runUntil(16.1);
			assert.equal(child.running.signOfLifeMissingSince, undefined, "a new sign clears the mark within a second");

			const result = await child.settle(30);

			assert.deepEqual(child.stopSeconds, [15 + FROZEN_STOP_AFTER_S]);
			assert.equal(result.timedOut, "idle-timeout");
		});

		void it("does not take transcript entries without a stamp for signs of life, such as the entry of an aborted model request", async (t) => {
			const child = watchLimitedChild(t, mode, IDLE_TEN);

			for (const second of [5, 11, 13, 19]) {
				// oxlint-disable-next-line eslint/no-await-in-loop -- Each entry follows the one before it.
				await child.runUntil(second);
				child.say("Request aborted.");
			}

			assert.equal(child.running.signOfLifeMissingSince, child.running.startTime);
			await child.settle(20);

			assert.deepEqual(child.stopSeconds, [FROZEN_STOP_AFTER_S]);
		});

		void it("stops a frozen child as an idle-timeout, failed, also for a parent in a synchronous wait", async (t) => {
			const child = watchLimitedChild(t, mode, { ...IDLE_TEN, async: false });
			setRunningSubagent(Object.assign(child.running, { completionPromise: child.watching }));
			const waiting = waitForSubagent({ id: child.running.id });

			const result = await child.settle(30);
			const waited = await waiting;

			assert.deepEqual(child.stopSeconds, [FROZEN_STOP_AFTER_S]);
			assert.equal(result.timedOutAfter, 10);
			assert.equal(buildCompletedSubagentResult(child.running, result).status, "failed");
			assert.equal(readSubagentTimeoutSidecar(child.sessionFile)?.kind, "idle-timeout");
			assert.equal(detailsOf(waited).timedOut, "idle-timeout");
			assert.match(textOf(waited), /gave no sign of life/);
		});

		for (const [when, awake] of [
			["before the sign was due", 5],
			["after the sign was missed", SIGN_DUE_AFTER_S + 6],
		] as const) {
			void it(`does not count the time in which the computer slept, ${when}`, async (t) => {
				const child = watchLimitedChild(t, mode, IDLE_TEN);

				await child.runUntil(awake);
				child.sleepComputer(3600);
				await child.runUntil(3600 + awake + 2);
				assert.deepEqual(child.stopSeconds, [], "the child gets time to react after the wake-up");

				if (awake < SIGN_DUE_AFTER_S) assert.equal(child.running.signOfLifeMissingSince, undefined, "no alert yet");
				child.signOfLife();
				await child.runUntil(3600 + awake + 4);
				assert.equal(child.running.signOfLifeMissingSince, undefined);
				assert.deepEqual(child.stopSeconds, []);
			});
		}

		void it("gives a child longer than one step of its clock to sign after the computer slept, then marks it", async (t) => {
			const child = watchLimitedChild(t, mode, { timeoutBudget: { idleTimeoutSeconds: 600 } });
			const wokeAt = 60 + 3600;

			await child.runUntil(60);
			child.sleepComputer(3600);
			await child.runUntil(wokeAt + CHILD_CLOCK_STEP_S + 1);
			assert.equal(child.running.signOfLifeMissingSince, undefined);
			await child.runUntil(wokeAt + 2 * CHILD_CLOCK_STEP_S);
			assert.equal(child.running.signOfLifeMissingSince, child.running.startTime);
			child.exit(0, { type: "done" });
			await child.settle(5);
		});

		void it("still stops a child that stays frozen after the computer slept", async (t) => {
			const child = watchLimitedChild(t, mode, IDLE_TEN);

			await child.runUntil(5);
			child.sleepComputer(3600);
			const result = await child.settle(30);

			assert.equal(result.timedOut, "idle-timeout");
		});

		void it("neither marks nor stops a child during its declared wait for an answer, and counts from its deadline", async (t) => {
			const child = watchLimitedChild(t, mode, IDLE_TEN);
			const { startTime } = child.running;
			writeAnswerWaitSidecar(child.sessionFile, {
				questionId: "m-1a2b3c4d",
				deadlineAt: startTime + 60_000,
				runStartedAt: startTime,
			});

			await child.runUntil(60 + SIGN_DUE_AFTER_S - 0.1);
			assert.equal(child.running.signOfLifeMissingSince, undefined);
			await child.settle(20);

			assert.deepEqual(child.stopSeconds, [60 + FROZEN_STOP_AFTER_S]);
		});
	});
}
