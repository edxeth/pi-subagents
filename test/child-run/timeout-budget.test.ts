import { creditDeclaredWait, observeProgressStamp } from "../../src/child-run/timeout/child-progress.ts";
import { createOverdueSignWatch } from "../../src/child-run/timeout/overdue-sign-watch.ts";
import { checkSubagentTimeout, reportPhaseDue } from "../../src/child-run/timeout/timeout-budget.ts";
import { formatTimeoutOutcome, formatTimeoutSeconds } from "../../src/child-run/timeout/timeout-messages.ts";
import { resolveSubagentTimeoutState, resolveTimeoutWarnThreshold } from "../../src/launch/policy.ts";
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

function watchEverySecond(running: RunningSubagent, seconds: number) {
	const look = createOverdueSignWatch(running);

	for (let second = 0; second <= seconds; second++) look(running.startTime + second * 1000);

	return checkSubagentTimeout(running, running.startTime + seconds * 1000);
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

	void it("stops a child without a sign of life one full idle limit after the sign was due, counted from the last sign", () => {
		const child = makeRunning({ timeoutBudget: { idleTimeoutSeconds: 10 }, startTime: 0, lastProgressAt: 50_000 });

		watchEverySecond(child, 61);
		assert.equal(child.signOfLifeMissingSince, undefined);
		watchEverySecond(child, 62);
		assert.equal(child.signOfLifeMissingSince, 50_000, "due at the limit plus 20% of it");
		assert.equal(watchEverySecond(child, 71), null);
		assert.deepEqual(watchEverySecond(child, 72), { kind: "idle-timeout", seconds: 10 });
	});

	void it("gives a child with a long idle limit at most a minute to act before its sign of life is overdue", () => {
		const child = makeRunning({ timeoutBudget: { idleTimeoutSeconds: 1000 }, startTime: 0 });

		watchEverySecond(child, 1059);
		assert.equal(child.signOfLifeMissingSince, undefined);
		watchEverySecond(child, 1060);
		assert.equal(child.signOfLifeMissingSince, 0);
	});

	void it("reports the wall clock when both budgets expire in the same tick", () => {
		const expired = checkSubagentTimeout(
			makeRunning({ timeoutBudget: { timeoutSeconds: 30, idleTimeoutSeconds: 10 }, startTime: 0 }),
			60_000,
		);

		assert.deepEqual(expired, { kind: "timeout", seconds: 30 });
	});

	void it("opens the report phase once, before the time limit by 20% of it and at most two minutes", () => {
		const short = makeRunning({ timeoutBudget: { timeoutSeconds: 100 }, startTime: 0 });
		const long = makeRunning({ timeoutBudget: { timeoutSeconds: 1000 }, startTime: 0 });

		assert.equal(reportPhaseDue(short, 79_999), false);
		assert.equal(reportPhaseDue(short, 80_000), true);
		assert.equal(reportPhaseDue(long, 879_999), false);
		assert.equal(reportPhaseDue(long, 880_000), true);
		assert.equal(reportPhaseDue({ ...short, reportPhaseOpen: true }, 90_000), false, "it opens only once");
	});

	void it("opens no report phase for an idle limit", () => {
		const child = makeRunning({ timeoutBudget: { idleTimeoutSeconds: 10 }, startTime: 0 });

		assert.equal(reportPhaseDue(child, 1_000_000), false);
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
		assert.deepEqual(watchEverySecond(running, 25), { kind: "idle-timeout", seconds: 10 });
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
		assert.equal(watchEverySecond(running, 26), null);
		assert.equal(running.signOfLifeMissingSince, undefined);

		creditDeclaredWait(running, wait, running.startTime + 65_000);
		assert.equal(running.lastProgressAt, running.startTime + 60_000);
		assert.equal(watchEverySecond(running, 81), null);
		assert.deepEqual(watchEverySecond(running, 82), { kind: "idle-timeout", seconds: 10 });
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
		assert.deepEqual(watchEverySecond(running, 22), { kind: "idle-timeout", seconds: 10 });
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

	void it("warns at 80% whenever a time limit is set, unless the agent sets another share or turns the warning off", () => {
		assert.equal(resolveTimeoutWarnThreshold({ timeout: 60 }), 80);
		assert.equal(resolveTimeoutWarnThreshold({ timeout: 60, timeoutWarnThreshold: "50.9%" }), 50);
		assert.equal(resolveTimeoutWarnThreshold({ timeout: 60, timeoutWarnThreshold: "false" }), undefined);
		assert.equal(resolveTimeoutWarnThreshold({ timeoutWarnThreshold: "50%" }), undefined, "no time limit, no warning");
	});

	void it("falls back to 80% for an unreadable threshold in stored launch metadata", () => {
		assert.equal(resolveTimeoutWarnThreshold({ timeout: 60, timeoutWarnThreshold: "bogus" }), 80);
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

	void it("never says that a child without text produced nothing, because it can have changed files", () => {
		const silent = { ...base, timedOut: "idle-timeout", timedOutAfter: 180 } as const;

		const changesDelivery = { sessionFile: "/s.jsonl", lastCaptureCommit: null };
		const unknown = formatTimeoutOutcome(silent, false);
		const changed = formatTimeoutOutcome({ ...silent, worktreeRunEnd: { note: "", changesDelivery } }, false);

		assert.match(unknown, /limit of 3m without activity/);
		assert.match(unknown, /It can still have changed files/);
		assert.match(changed, /it changed files in its worktree/);

		for (const text of [unknown, changed]) {
			assert.doesNotMatch(text, /produced (nothing|no )/);
			assert.doesNotMatch(text, /Mapped the auth flow/);
		}
	});

	void it("warns after a frozen child that what it ran can still be running, because it could not stop it", () => {
		const stopped = { ...base, timedOutAfter: 180, timedOutDuring: "bash `make all` (for 6m)" } as const;

		assert.match(
			formatTimeoutOutcome({ ...stopped, timedOut: "idle-timeout" }, true),
			/still running: bash `make all` \(for 6m\)\. [^.]*can still run now/,
		);
		assert.doesNotMatch(formatTimeoutOutcome({ ...stopped, timedOut: "timeout" }, true), /can still run now/);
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

	void it("offers a resume under the same limit only when the agent allows a resume", () => {
		const outcome = { ...base, timedOut: "timeout", timedOutAfter: 900 } as const;

		assert.match(formatTimeoutOutcome(outcome, true), /A resume gets the same limit/);
		assert.doesNotMatch(
			formatTimeoutOutcome({ ...outcome, timeoutBlocksResume: true }, true),
			/A resume gets the same limit/,
		);
	});
});
