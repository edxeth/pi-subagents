import { creditDeclaredWait, observeProgressStamp } from "../../src/child-run/timeout/child-progress.ts";
import {
	checkSubagentTimeout,
	checkSubagentTimeoutWrapUp,
	getSubagentNextDeadlineAt,
} from "../../src/child-run/timeout/timeout-budget.ts";
import { formatTimeoutOutcome, formatTimeoutSeconds } from "../../src/child-run/timeout/timeout-messages.ts";
import { resolveSubagentTimeoutState } from "../../src/launch/policy.ts";
import type { RunningSubagent } from "../../src/types.ts";
import { assert, describe, it } from "../support/index.ts";

function makeRunning(overrides: Partial<RunningSubagent> = {}) {
	const runningSubagent: RunningSubagent = {
		id: "budget",
		name: "budget-child",
		task: "work",
		mode: "background",
		executionState: "running",
		deliveryState: "detached",
		parentClosePolicy: "terminate",
		startTime: 1_000_000,
		sessionFile: "/tmp/does-not-exist.jsonl",
		...overrides,
	};

	return runningSubagent;
}

void describe("timeout budget math", () => {
	void it("leaves a child with no configured budget unbounded", () => {
		const running = makeRunning();
		assert.equal(checkSubagentTimeout(running, running.startTime + 86_400_000), null);
	});

	void it("expires the wall-clock budget only once it is fully spent", () => {
		const budget = { timeoutSeconds: 30 };
		assert.equal(
			checkSubagentTimeout(makeRunning({ timeoutBudget: budget, startTime: 0, lastProgressAt: 0 }), 29_999),
			null,
		);
		assert.deepEqual(
			checkSubagentTimeout(makeRunning({ timeoutBudget: budget, startTime: 0, lastProgressAt: 0 }), 30_000),
			{ kind: "timeout", seconds: 30 },
		);
	});

	void it("expires the idle budget from the last progress, not from launch", () => {
		const budget = { idleTimeoutSeconds: 10 };
		assert.equal(
			checkSubagentTimeout(makeRunning({ timeoutBudget: budget, startTime: 0, lastProgressAt: 57_000 }), 60_000),
			null,
		);
		assert.deepEqual(
			checkSubagentTimeout(makeRunning({ timeoutBudget: budget, startTime: 0, lastProgressAt: 50_000 }), 60_000),
			{
				kind: "idle-timeout",
				seconds: 10,
			},
		);
	});

	void it("reports the wall clock when both budgets expire in the same tick", () => {
		const expired = checkSubagentTimeout(
			makeRunning({ timeoutBudget: { timeoutSeconds: 30, idleTimeoutSeconds: 10 }, startTime: 0 }),
			60_000,
		);

		assert.deepEqual(expired, { kind: "timeout", seconds: 30 });
	});

	void it("reserves the configured remainder before either hard limit", () => {
		assert.equal(
			checkSubagentTimeoutWrapUp(
				makeRunning({
					timeoutBudget: { timeoutSeconds: 100 },
					timeoutWarnThreshold: 80,
					startTime: 0,
					lastProgressAt: 0,
				}),
				79_999,
			),
			null,
		);
		assert.deepEqual(
			checkSubagentTimeoutWrapUp(
				makeRunning({
					timeoutBudget: { timeoutSeconds: 100 },
					timeoutWarnThreshold: 80,
					startTime: 0,
					lastProgressAt: 0,
				}),
				80_000,
			),
			{
				kind: "timeout",
				seconds: 100,
				threshold: 80,
			},
		);
		assert.deepEqual(
			checkSubagentTimeoutWrapUp(
				makeRunning({
					timeoutBudget: { timeoutSeconds: 200, idleTimeoutSeconds: 20 },
					timeoutWarnThreshold: 80,
					startTime: 0,
					lastProgressAt: 70_000,
				}),
				86_000,
			),
			{
				kind: "idle-timeout",
				seconds: 20,
				threshold: 80,
			},
		);
	});

	void it("does not let wrap-up output reset the idle hard deadline", () => {
		const running = makeRunning({
			timeoutBudget: { idleTimeoutSeconds: 10 },
			timeoutWarnThreshold: 80,
			lastProgressAt: 1_000_000,
			timeoutWrapUp: { kind: "idle-timeout", seconds: 10, threshold: 80 },
			timeoutWrapUpMode: true,
			timeoutWrapUpDeadlineAt: 1_010_000,
		});

		running.lastProgressAt = 1_009_000;
		assert.deepEqual(checkSubagentTimeout(running, 1_010_000), {
			kind: "idle-timeout",
			seconds: 10,
		});
	});

	void it("requests only one wrap-up phase for a run", () => {
		const running = makeRunning({
			timeoutBudget: { timeoutSeconds: 10 },
			timeoutWarnThreshold: 80,
		});

		assert.deepEqual(checkSubagentTimeoutWrapUp(running, running.startTime + 8_000), {
			kind: "timeout",
			seconds: 10,
			threshold: 80,
		});
		running.timeoutWrapUp = { kind: "timeout", seconds: 10, threshold: 80 };
		assert.equal(checkSubagentTimeoutWrapUp(running, running.startTime + 9_000), null);
	});

	void it("restarts the idle clock when the nested-tool stamp changes, after a baseline", () => {
		const running = makeRunning({ timeoutBudget: { idleTimeoutSeconds: 10 } });

		observeProgressStamp(running, "41:7", running.startTime + 1_000);
		assert.equal(running.lastProgressAt, undefined);

		observeProgressStamp(running, "41:7", running.startTime + 2_000);
		assert.equal(running.lastProgressAt, undefined, "an unchanged stamp is no progress");

		observeProgressStamp(running, "52:1", running.startTime + 3_000);
		assert.equal(running.lastProgressAt, running.startTime + 3_000);

		observeProgressStamp(running, undefined, running.startTime + 4_000);
		assert.equal(running.lastProgressAt, running.startTime + 3_000);
		assert.deepEqual(checkSubagentTimeout(running, running.startTime + 13_000), {
			kind: "idle-timeout",
			seconds: 10,
		});
	});

	void it("credits the first stamp a child writes when no stamp existed at the baseline", () => {
		const running = makeRunning({ timeoutBudget: { idleTimeoutSeconds: 10 } });
		observeProgressStamp(running, undefined, running.startTime + 1_000);
		observeProgressStamp(running, "52:1", running.startTime + 2_000);
		assert.equal(running.lastProgressAt, running.startTime + 2_000);
	});

	void it("counts a declared wait for the parent's answer as progress, up to its deadline", () => {
		const running = makeRunning({ timeoutBudget: { idleTimeoutSeconds: 10 } });
		const wait = { questionId: "m-1a2b3c4d", deadlineAt: running.startTime + 60_000, runStartedAt: running.startTime };

		creditDeclaredWait(running, wait, running.startTime + 15_000);
		assert.equal(running.lastProgressAt, running.startTime + 15_000);
		assert.equal(checkSubagentTimeout(running, running.startTime + 15_000), null);
		assert.equal(
			checkSubagentTimeoutWrapUp({ ...running, timeoutWarnThreshold: 80 }, running.startTime + 22_000),
			null,
		);

		creditDeclaredWait(running, wait, running.startTime + 65_000);
		assert.equal(running.lastProgressAt, running.startTime + 60_000);
		assert.equal(checkSubagentTimeout(running, running.startTime + 69_000), null);
		assert.deepEqual(checkSubagentTimeout(running, running.startTime + 70_000), { kind: "idle-timeout", seconds: 10 });
	});

	void it("never moves the idle clock backwards for a declared wait", () => {
		const running = makeRunning({ timeoutBudget: { idleTimeoutSeconds: 10 }, lastProgressAt: 1_050_000 });

		creditDeclaredWait(
			running,
			{ questionId: "m-1a2b3c4d", deadlineAt: running.startTime + 20_000, runStartedAt: running.startTime },
			running.startTime + 30_000,
		);
		assert.equal(running.lastProgressAt, 1_050_000, "output after the deadline outranks the capped credit");
	});

	void it("ignores a wait that another run of the session declared", () => {
		const running = makeRunning({ timeoutBudget: { idleTimeoutSeconds: 10 } });

		creditDeclaredWait(
			running,
			{ questionId: "m-1a2b3c4d", deadlineAt: running.startTime + 60_000, runStartedAt: running.startTime - 1 },
			running.startTime + 15_000,
		);
		assert.equal(running.lastProgressAt, undefined);
		assert.deepEqual(checkSubagentTimeout(running, running.startTime + 15_000), { kind: "idle-timeout", seconds: 10 });
	});

	void it("stops reporting an expiry once a kill is already underway", () => {
		const running = makeRunning({ timeoutBudget: { timeoutSeconds: 5 } });
		assert.deepEqual(checkSubagentTimeout(running, running.startTime + 5_000), { kind: "timeout", seconds: 5 });
		running.timeoutExpiry = { kind: "timeout", seconds: 5 };
		assert.equal(checkSubagentTimeout(running, running.startTime + 9_000), null);
	});

	void it("formats budgets in the unit they were written in", () => {
		assert.equal(formatTimeoutSeconds(45), "45s");
		assert.equal(formatTimeoutSeconds(59), "59s");
		assert.equal(formatTimeoutSeconds(60), "1m");
		assert.equal(formatTimeoutSeconds(90), "90s");
		assert.equal(formatTimeoutSeconds(120), "2m");
		assert.equal(formatTimeoutSeconds(3600), "1h");
		assert.equal(formatTimeoutSeconds(7200), "2h");
	});

	void it("keeps minutes when a budget over an hour is not a whole number of hours", () => {
		assert.equal(formatTimeoutSeconds(5400), "90m");
		assert.equal(formatTimeoutSeconds(3660), "61m");
		assert.equal(formatTimeoutSeconds(3601), "3601s");
	});
});

void it("warns against the last child progress while an idle budget is armed", () => {
	const running = makeRunning({
		timeoutBudget: { idleTimeoutSeconds: 60 },
		timeoutWarnThreshold: 50,
		lastProgressAt: 1_030_000,
	});

	assert.equal(getSubagentNextDeadlineAt(running), 1_030_000 + 30_000);
});

void it("warns from the start time when an idle budget has seen no progress yet", () => {
	const running = makeRunning({
		timeoutBudget: { idleTimeoutSeconds: 60 },
		timeoutWarnThreshold: 50,
	});

	assert.equal(getSubagentNextDeadlineAt(running), 1_000_000 + 30_000);
});

void it("keeps warning deadlines out once a wrap-up phase is running", () => {
	const running = makeRunning({
		timeoutBudget: { idleTimeoutSeconds: 60 },
		timeoutWarnThreshold: 50,
		timeoutWrapUp: { kind: "idle-timeout", seconds: 60, threshold: 50 },
		lastProgressAt: 1_030_000,
	});

	assert.equal(getSubagentNextDeadlineAt(running), 1_090_000);
});

void describe("timeout launch state", () => {
	void it("carries nothing for an agent with no budget", () => {
		assert.deepEqual(resolveSubagentTimeoutState({ onTimeout: "block-resume" }), {});
	});

	void it("carries only the budgets the agent set", () => {
		assert.deepEqual(resolveSubagentTimeoutState({ idleTimeout: 120 }), {
			timeoutBudget: { idleTimeoutSeconds: 120 },
		});
	});

	void it("carries the resume block only when the agent opted into it", () => {
		assert.deepEqual(resolveSubagentTimeoutState({ timeout: 60 }), {
			timeoutBudget: { timeoutSeconds: 60 },
		});
		assert.deepEqual(resolveSubagentTimeoutState({ timeout: 60, onTimeout: "block-resume" }), {
			timeoutBudget: { timeoutSeconds: 60 },
			timeoutBlocksResume: true,
		});
	});

	void it("carries a valid wrap-up threshold only when a budget exists", () => {
		assert.deepEqual(resolveSubagentTimeoutState({ timeoutWarnThreshold: "80%" }), {});
		assert.deepEqual(resolveSubagentTimeoutState({ timeout: 60, timeoutWarnThreshold: "80.9%" }), {
			timeoutBudget: { timeoutSeconds: 60 },
			timeoutWarnThreshold: 80,
		});
		assert.deepEqual(resolveSubagentTimeoutState({ timeout: 60, timeoutWarnThreshold: "bogus" }), {
			timeoutBudget: { timeoutSeconds: 60 },
		});
	});
});

void describe("timeout outcome text", () => {
	const base = { name: "scout", elapsed: 900, summary: "Mapped the auth flow." } as const;

	void it("names the spent wall-clock budget and keeps the partial work", () => {
		const text = formatTimeoutOutcome({ ...base, timedOut: "timeout", timedOutAfter: 900 }, true);

		assert.match(text, /the system stopped it after 15m/);
		assert.match(text, /limit of 15m for the whole run/);
		assert.match(text, /Mapped the auth flow\./);
		assert.match(text, /smaller task/);
	});

	void it("says plainly that a silent child produced nothing", () => {
		const text = formatTimeoutOutcome({ ...base, timedOut: "idle-timeout", timedOutAfter: 180 }, false);

		assert.match(text, /limit of 3m without output/);
		assert.match(text, /It produced no output before it stopped/);
		assert.doesNotMatch(text, /Mapped the auth flow/);
	});

	void it("says that a stop by either limit is not a failure", () => {
		for (const timedOut of ["timeout", "idle-timeout"] as const) {
			for (const hasOutput of [true, false]) {
				assert.match(
					formatTimeoutOutcome({ ...base, timedOut, timedOutAfter: 180 }, hasOutput),
					/A limit stop is not a failure\./,
				);
			}
		}
	});

	void it("says that the parent's messages do not count as output only for an idle-limit stop", () => {
		const steerNote = /messages you sent it do not count as its output/;
		assert.match(formatTimeoutOutcome({ ...base, timedOut: "idle-timeout", timedOutAfter: 180 }, false), steerNote);
		assert.doesNotMatch(formatTimeoutOutcome({ ...base, timedOut: "timeout", timedOutAfter: 900 }, false), steerNote);
	});

	void it("offers a resume under the same limit only when the agent allows a resume", () => {
		const outcome = { ...base, timedOut: "timeout", timedOutAfter: 900 } as const;

		assert.match(formatTimeoutOutcome(outcome, true), /A resume gets the same limit/);
		assert.doesNotMatch(
			formatTimeoutOutcome({ ...outcome, timeoutBlocksResume: true }, true),
			/A resume gets the same limit/,
		);
	});
});
