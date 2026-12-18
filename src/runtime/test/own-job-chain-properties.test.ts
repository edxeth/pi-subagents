import * as fc from "fast-check";
import { loadProcessTools } from "../background-job-group.ts";
import { admitJob, type BackgroundJob } from "../background-jobs.ts";
import { IDLE_ALERTS_PER_TASK, startObservationTask } from "../observation-ledger.ts";
import { noteOwnActivity, startOwnJobsChain, takeOwnJobsAlert, tickOwnJobsClock } from "../own-job-alerts.ts";
import { assert, describe, it } from "../../../test/support/index.ts";

const SECOND = 1000;

const MINUTE = 60 * SECOND;

const LIMIT_MS = 10 * SECOND;

const DEADLINE_GRACE_MS = 60 * SECOND;

const DEADLINE_CAP_MS = 60 * MINUTE;

const STEPS_PER_CHAIN = 3;

type Op =
	| { kind: "poll"; gapMs: number }
	| { kind: "activity"; gapMs: number }
	| { kind: "park"; parked: boolean }
	| { kind: "job-start"; timeLimitMs: number | undefined }
	| { kind: "job-end" }
	| { kind: "reload" }
	| { kind: "switch"; to: number };

const op: fc.Arbitrary<Op> = fc.oneof(
	{
		weight: 30,
		arbitrary: fc.record({ kind: fc.constant("poll" as const), gapMs: fc.integer({ min: 0, max: 4000 }) }),
	},
	{ weight: 15, arbitrary: fc.record({ kind: fc.constant("poll" as const), gapMs: fc.constant(4000) }) },
	{
		weight: 1,
		arbitrary: fc.record({ kind: fc.constant("activity" as const), gapMs: fc.integer({ min: 1, max: 4000 }) }),
	},
	{ weight: 1, arbitrary: fc.record({ kind: fc.constant("park" as const), parked: fc.boolean() }) },
	{
		weight: 1,
		arbitrary: fc.record({
			kind: fc.constant("job-start" as const),
			timeLimitMs: fc.oneof(
				{ weight: 1, arbitrary: fc.constant(undefined) },
				{ weight: 3, arbitrary: fc.integer({ min: 1, max: 90 * SECOND }) },
			),
		}),
	},
	{ weight: 1, arbitrary: fc.record({ kind: fc.constant("job-end" as const) }) },
	{ weight: 1, arbitrary: fc.record({ kind: fc.constant("reload" as const) }) },
	{ weight: 1, arbitrary: fc.record({ kind: fc.constant("switch" as const), to: fc.integer({ min: 0, max: 2 }) }) },
);

interface ModelChain {
	sent: number;
	pinnedMs?: number;
	activity: number;
}

let runNumber = 0;

let jobNumber = 0;

function admit(startedAt: number, timeLimitMs: number | undefined) {
	jobNumber += 1;

	const job: BackgroundJob = {
		id: `j-prop${jobNumber}`,
		command: "sleep 3600",
		cwd: "/",
		logPath: "/nonexistent/own-job-chain-properties.log",
		startedAt,
		state: "running",
		logCuts: 0,
	};

	if (timeLimitMs !== undefined) job.timeLimitMs = timeLimitMs;
	admitJob({
		job,
		stop: () => {},
		ended: new Promise(() => {}),
		shellExited: false,
		stopAfterScan: false,
		stopWatch: () => {},
		processTools: loadProcessTools,
		forgetRecord: () => {},
	});

	return job;
}

function firstThresholdMs(jobs: readonly BackgroundJob[], countStart: number) {
	if (jobs.some((job) => job.timeLimitMs === undefined)) return LIMIT_MS;
	const deadline = Math.min(...jobs.map((job) => job.startedAt + (job.timeLimitMs ?? 0)));

	return Math.max(LIMIT_MS, Math.min(Math.max(0, deadline - countStart) + DEADLINE_GRACE_MS, DEADLINE_CAP_MS));
}

function latestStepReached(silenceMs: number, firstMs: number, sent: number) {
	let due: number | undefined;

	for (let step = sent; step < STEPS_PER_CHAIN; step++) if (silenceMs >= firstMs * 3 ** step) due = step;

	return due;
}

void describe("own-job alert chain of a root session (issue 02)", () => {
	void it("alerts exactly when a parked count reaches its chain's next step, keeps steps and the pinned threshold per session across reloads and switches, measures a deadline from the count's start, and shares the task budget", () => {
		const seen = { alerts: 0, followUps: 0, deadlineThresholds: 0, afterSwitch: 0 };

		fc.assert(
			fc.property(
				fc.integer({ min: 0, max: 2_000_000_000_000 }),
				fc.array(op, { minLength: 50, maxLength: 400, size: "max" }),
				(start, ops) => {
					runNumber += 1;
					startObservationTask(undefined);
					const sessions = [0, 1, 2].map((index) => `prop-${runNumber}-${index}`);
					const model = new Map<string, ModelChain>();
					const jobs: BackgroundJob[] = [];
					let now = start;
					let session = sessions[0];
					let parked = true;
					let used = 0;
					let countKey: string | undefined;
					let countStart = now;
					let alertNumber = 0;
					let switched = false;

					const startSession = (id: string, reload: boolean) => {
						startOwnJobsChain(id, now, reload);

						if (reload) return;
						const known = model.get(id);

						if (known) known.activity += 1;
						else model.set(id, { sent: 0, activity: 0 });
						countKey = undefined;
					};

					session = sessions[0];
					startSession(session, false);

					try {
						for (const step of ops) {
							const chain = model.get(session);

							if (!chain) throw new Error(`no model chain for ${session}`);

							if (step.kind === "activity") {
								now += step.gapMs;
								noteOwnActivity(now);
								chain.activity += 1;
								continue;
							}

							if (step.kind === "park") {
								parked = step.parked;
								continue;
							}

							if (step.kind === "job-start") {
								jobs.push(admit(now, step.timeLimitMs));
								continue;
							}

							if (step.kind === "job-end") {
								const running = jobs.find((job) => job.state === "running");

								if (running) running.state = "exited";
								continue;
							}

							if (step.kind === "reload") {
								startSession(session, true);
								continue;
							}

							if (step.kind === "switch") {
								switched ||= sessions[step.to] !== session;
								session = sessions[step.to];
								startSession(session, false);
								continue;
							}

							now += step.gapMs;
							const running = jobs.filter((job) => job.state === "running");
							const key = parked && running.length > 0 ? `${session}|${chain.activity}` : undefined;

							if (key !== countKey && key !== undefined) countStart = now;
							countKey = key;
							tickOwnJobsClock(parked, now);
							alertNumber += 1;
							const taken = takeOwnJobsAlert(parked, LIMIT_MS, false, `a${alertNumber}`, now);

							const remaining = IDLE_ALERTS_PER_TASK - used;
							const budgetAllows = remaining > 0 && (chain.sent === 0 || remaining > 1);
							const firstMs = chain.pinnedMs ?? firstThresholdMs(running, countStart);
							const silenceMs = now - countStart;

							const due =
								key !== undefined && budgetAllows ? latestStepReached(silenceMs, firstMs, chain.sent) : undefined;

							if (due === undefined) {
								assert.equal(taken, undefined, `no alert due at +${now - start} ms`);
								continue;
							}

							assert.ok(taken, `an alert is due at +${now - start} ms, step ${due}`);
							used += 1;
							seen.alerts += 1;

							if (chain.sent > 0) seen.followUps += 1;

							if (firstMs !== LIMIT_MS) seen.deadlineThresholds += 1;

							if (switched) seen.afterSwitch += 1;
							chain.sent = due + 1;
							chain.pinnedMs = firstMs;
							assert.deepEqual(
								[
									taken.details.sessionId,
									taken.details.thresholdMs,
									taken.details.silenceMs,
									taken.details.alert,
									taken.details.jobIds,
								],
								[session, firstMs, silenceMs, used, running.map((job) => job.id)],
							);
						}
					} finally {
						for (const job of jobs) job.state = "exited";
					}
				},
			),
			// WARNING: long op lists shrink for minutes; past 30 s the failure reports the counterexample shrunk so far.
			{ numRuns: 300, interruptAfterTimeLimit: 30_000, markInterruptAsFailure: true },
		);

		assert.ok(
			seen.alerts > 0 && seen.followUps > 0 && seen.deadlineThresholds > 0 && seen.afterSwitch > 0,
			`the generated runs reach every kind of alert: ${JSON.stringify(seen)}`,
		);
	});
});
