import * as fc from "fast-check";
import { ATTENTION_ALERT_MESSAGE_TYPE } from "../alert-message.ts";
import { installAttentionAlerts } from "../attention-alerts.ts";
import { startObservationTask } from "../../observe/observation-ledger.ts";
import type { ChildJob, ChildStateSnapshot } from "../../child-state/child-state-sidecar.ts";
import type { RunningSubagent } from "../../types.ts";
import { afterEach, assert, describe, it } from "../../../test/support/index.ts";
import { extensionContext } from "../../../test/support/extension-context.ts";
import { ExtensionRecorder } from "../../../test/support/extension-recorder.ts";
import {
	bashCall,
	detailsOf,
	type IdleAlertOptions,
	MINUTE,
	POLL_MS,
	pollsFrom,
	runningChild,
	SECOND,
	type Sent,
	T0,
	textOf,
	writeState,
} from "../../../test/support/idle-alert-polls.ts";
import { resetSubagentState } from "../../../test/support/running-subagents.ts";

function sleepJob(overrides: Partial<ChildJob> = {}) {
	return {
		id: "j-1a2b",
		title: "Wait for the deploy",
		command: "sleep 3600",
		state: "running",
		startedAt: T0 - MINUTE,
		logPath: "/tmp/pi-jobs-test/j-1a2b.log",
		...overrides,
	} satisfies ChildJob;
}

function writeParked(child: RunningSubagent, overrides: Partial<ChildStateSnapshot> = {}) {
	writeState(child, { state: "idle", since: T0, jobs: [sleepJob()], ...overrides });
}

function alertMinutes(from: number, to: number, overrides: Partial<IdleAlertOptions> = {}) {
	const alerted: Array<[number, Sent]> = [];

	for (let now = from; now <= to; now += POLL_MS) {
		for (const sent of pollsFrom(now, now, overrides)) alerted.push([(now - T0) / MINUTE, sent]);
	}

	return alerted;
}

function firstAlertMinute(jobs: ChildJob[]) {
	resetSubagentState();
	startObservationTask(undefined);
	writeParked(runningChild(), { jobs });
	const [first] = alertMinutes(T0, T0 + 61 * MINUTE);

	return first?.[0];
}

function jobLinesOfFirstAlert(job: ChildJob) {
	resetSubagentState();
	startObservationTask(undefined);
	writeParked(runningChild(), { jobs: [job] });
	const [first] = alertMinutes(T0, T0 + 10 * MINUTE);
	const lines = textOf(first[1]).split("\n");

	return lines.slice(
		3,
		lines.findIndex((line) => line.startsWith("It is still running")),
	);
}

void describe("idle alerts: a child parked on its background jobs alerts its parent", () => {
	afterEach(() => resetSubagentState());

	void it("alerts after 10, 30 and 90 minutes parked, never before, and job output does not restart the count", () => {
		startObservationTask(undefined);
		const child = runningChild();
		writeParked(child);
		const alerted: Array<[number, Sent]> = [];

		for (let now = T0; now <= T0 + 5 * 60 * MINUTE; now += POLL_MS) {
			if ((now - T0) % (5 * MINUTE) === 0) {
				const at = now - MINUTE;
				writeParked(child, {
					jobs: [sleepJob({ output: `tick ${at}\ndeploy pending`, outputAt: at, outputRevision: (now - T0) / MINUTE })],
				});
			}

			for (const sent of pollsFrom(now, now)) alerted.push([(now - T0) / MINUTE, sent]);
		}

		assert.deepEqual(
			alerted.map(([minute]) => minute),
			[10, 30, 90],
		);
		const sent = alerted.map(([, each]) => each);
		const details = detailsOf(sent[0]);
		assert.deepEqual(
			[details.reason, details.reason === "parked" ? details.jobIds : undefined, details.alert, details.alertsPerTask],
			["parked", ["j-1a2b"], 1, 4],
		);
		assert.deepEqual(
			sent.map((each) => detailsOf(each).alert),
			[1, 2, 3],
			"each follow-up counts against the task's idle budget",
		);
		const text = textOf(sent[0]).split("\n");
		assert.match(text[0], /^Subagent builder-\d+ \[i\d+\] \(worker\): parked for 10m \(the alert limit is 10m\)\.$/);
		assert.equal(
			text[1],
			"It finished its turn and waits for its 1 background job to end, so its result has not arrived:",
		);
		assert.deepEqual(text.slice(2, 6), [
			"  j-1a2b (Wait for the deploy)  sleep 3600",
			"  running 11m 0s; last output 1m 0s ago:",
			`  | tick ${T0 + 9 * MINUTE}`,
			"  | deploy pending",
		]);
		assert.ok(textOf(sent[0]).includes(`subagent_message({ to: "${child.id}", kind: "request"`));
		assert.match(textOf(sent[0]), /wakes it in its held run\./);
		assert.ok(textOf(sent[0]).includes(`subagent_status({ who: "${child.id}", open: "<job id>" })`));
		assert.match(textOf(sent[0]), /the next alert about it comes after 30m parked/);
		assert.match(textOf(sent[2]), /This is the last alert about this parked child\./);
	});

	void it("restarts the count when the child takes a turn and parks again", () => {
		startObservationTask(undefined);
		const child = runningChild();
		writeParked(child);
		assert.equal(alertMinutes(T0, T0 + 8 * MINUTE).length, 0);

		writeParked(child, { since: T0 + 8 * MINUTE, lastActivityAt: T0 + 8 * MINUTE });

		assert.deepEqual(
			alertMinutes(T0 + 8 * MINUTE, T0 + 20 * MINUTE).map(([minute]) => minute),
			[18],
		);
	});

	void it("parks only a child whose end waits for its jobs, idle with a running job, with idle alerts on", () => {
		startObservationTask(undefined);
		const finishedJob = runningChild();
		writeParked(finishedJob, { jobs: [sleepJob({ state: "exited", exitCode: 0, endedAt: T0 })] });
		const inRun = runningChild();
		writeParked(inRun, { state: "waiting-model" });
		const paneWithoutAutoExit = runningChild({ mode: "interactive" });
		writeParked(paneWithoutAutoExit);
		const paneWithAutoExit = runningChild({ mode: "interactive", autoExit: true });
		writeParked(paneWithAutoExit);
		const alertsOff = runningChild({ idleAlertSeconds: 0 });
		writeParked(alertsOff);
		const background = runningChild();
		writeParked(background);

		const alerted = alertMinutes(T0, T0 + 11 * MINUTE);

		assert.deepEqual(
			alerted.map(([, sent]) => detailsOf(sent).id),
			[paneWithAutoExit.id, background.id],
		);
		const paneText = textOf(alerted[0][1]);
		assert.match(paneText, /It runs in a visible terminal/);
		assert.match(paneText, /wakes it\.\n/, "a pane child has no held run");
		assert.doesNotMatch(textOf(alerted[1][1]), /visible terminal/);
	});

	void it("uses the default ten minutes for timed and mixed jobs", () => {
		assert.deepEqual(
			[
				firstAlertMinute([sleepJob({ startedAt: T0, timeLimitMs: 20 * MINUTE })]),
				firstAlertMinute([sleepJob({ startedAt: T0, timeLimitMs: 20 * MINUTE }), sleepJob({ id: "j-2" })]),
				firstAlertMinute([sleepJob({ startedAt: T0, timeLimitMs: 2 * MINUTE })]),
				firstAlertMinute([sleepJob({ startedAt: T0, timeLimitMs: 120_000 * SECOND })]),
				firstAlertMinute([
					sleepJob({ startedAt: T0 - 5 * MINUTE, timeLimitMs: 30 * MINUTE }),
					sleepJob({ id: "j-2", startedAt: T0, timeLimitMs: 40 * MINUTE }),
				]),
			],
			[10, 10, 10, 10, 10],
		);
	});

	void it("uses the configured idle limit regardless of background job timeouts", () => {
		fc.assert(
			fc.property(
				fc.integer({ min: 1, max: 15 }),
				fc.array(fc.integer({ min: 60000, max: 14400000 }), { minLength: 1, maxLength: 5 }),
				(ticks, limits) => {
					resetSubagentState();
					startObservationTask(undefined);
					const child = runningChild({ idleAlertSeconds: (ticks * POLL_MS) / SECOND });
					writeParked(child, {
						jobs: limits.map((timeLimitMs, i) => sleepJob({ id: "j-" + i, startedAt: T0, timeLimitMs })),
					});
					const alerted = alertMinutes(T0, T0 + ticks * POLL_MS);
					assert.deepEqual(
						alerted.map(([minute]) => minute),
						[(ticks * POLL_MS) / MINUTE],
					);
				},
			),
		);
	});

	void it("restarts the idle count on activity before the first alert", () => {
		startObservationTask(undefined);
		const child = runningChild();
		const job = sleepJob({ startedAt: T0, timeLimitMs: 50 * MINUTE });
		writeParked(child, { jobs: [job] });
		assert.equal(alertMinutes(T0, T0 + 5 * MINUTE - POLL_MS).length, 0);

		writeParked(child, { lastActivityAt: T0 + 5 * MINUTE, jobs: [job] });
		const alerted = alertMinutes(T0 + 5 * MINUTE, T0 + 16 * MINUTE);

		assert.deepEqual(
			alerted.map(([minute]) => minute),
			[15],
		);
		assert.match(
			textOf(alerted[0][1]),
			/the alert limit is 10m; every job has its own time limit, the earliest ends 45m after/,
		);
	});

	void it("keeps the first alert's limit for the follow-ups it announced: activity after an alert does not shorten the backoff (review F3)", () => {
		startObservationTask(undefined);
		const child = runningChild();
		const job = sleepJob({ startedAt: T0, timeLimitMs: 180 * MINUTE });
		writeParked(child, { jobs: [job] });
		const first = alertMinutes(T0, T0 + 22 * MINUTE - POLL_MS);

		assert.deepEqual(
			first.map(([minute]) => minute),
			[10],
		);
		assert.match(textOf(first[0][1]), /the next alert about it comes after 30m parked/);

		writeParked(child, { lastActivityAt: T0 + 22 * MINUTE, jobs: [job] });
		const followUps = alertMinutes(T0 + 22 * MINUTE, T0 + 100 * MINUTE);

		assert.deepEqual(
			followUps.map(([minute]) => minute),
			[52],
			"the announced 30 minutes, counted from the restart at minute 22",
		);
		assert.match(textOf(followUps[0][1]), /parked for 30m \(the alert limit is 10m;/);
	});

	void it("shows a job's output and its age as separate facts, and never claims a job printed nothing (review F2)", () => {
		assert.deepEqual(jobLinesOfFirstAlert(sleepJob({ output: "deploy pending\n" })), [
			"  running 11m 0s; last output at an unknown time:",
			"  | deploy pending",
		]);
		assert.deepEqual(jobLinesOfFirstAlert(sleepJob({ outputAt: T0 + MINUTE })), [
			"  running 11m 0s; last output 9m 0s ago; its last lines are not available.",
		]);
		assert.deepEqual(jobLinesOfFirstAlert(sleepJob()), ["  running 11m 0s; no output recorded."]);
	});

	void it("continues one chain per child and generation: a job started again in a new parked spell does not restart the steps", () => {
		startObservationTask(undefined);
		const child = runningChild();
		writeParked(child);
		const first = alertMinutes(T0, T0 + 11 * MINUTE);

		const spell = T0 + 12 * MINUTE;
		writeParked(child, { since: spell, lastActivityAt: spell, jobs: [sleepJob({ id: "j-2", startedAt: spell })] });
		const again = alertMinutes(spell, spell + 31 * MINUTE).map(([minute]) => minute - 12);

		const resumed = T0 + 50 * MINUTE;
		writeParked(child, { generation: `${process.pid}.2`, since: resumed, lastActivityAt: resumed });
		const next = alertMinutes(resumed, resumed + 11 * MINUTE).map(([minute]) => minute - 50);

		assert.deepEqual([first.length, again, next], [1, [30], [10]]);
	});

	void it("shares the task's 4 idle alerts and their first-alert reserve with silent calls", () => {
		startObservationTask(undefined);
		const parked = runningChild();
		writeParked(parked);
		const hung = runningChild();
		writeState(hung, { runningTools: [bashCall()] });

		const alerted = alertMinutes(T0, T0 + 3 * 60 * MINUTE);

		const together = alerted.map(([minute, sent]) => [
			detailsOf(sent).id,
			detailsOf(sent).reason,
			minute,
			detailsOf(sent).alert,
		]);

		assert.match(
			textOf(alerted[2][1]),
			/No more alerts come about this parked child in this task: the last idle alert is kept/,
		);
		assert.deepEqual(together, [
			[parked.id, "parked", 10, 1],
			[hung.id, "idle", 10, 2],
			[parked.id, "parked", 30, 3],
		]);

		const later = T0 + 3 * 60 * MINUTE + POLL_MS;
		const nextChild = runningChild();
		writeParked(nextChild, { since: later, lastActivityAt: later });
		const late = alertMinutes(later, later + 11 * MINUTE);

		assert.deepEqual(
			late.map(([, sent]) => [detailsOf(sent).id, detailsOf(sent).alert]),
			[[nextChild.id, 4]],
			"a child that parks later still gets its first alert",
		);
	});

	void it("keeps polling for a parked child and wakes an idle parent with its alert", (t) => {
		t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: T0 });
		startObservationTask(undefined);
		const recorder = new ExtensionRecorder();
		recorder.setActiveTools(["subagent_message"]);
		installAttentionAlerts(recorder.api, POLL_MS);
		const ctx = extensionContext();
		const parked = runningChild({ idleAlertSeconds: 60 });
		writeParked(parked);
		recorder.emit({ type: "session_start", reason: "startup" }, ctx);

		try {
			for (let poll = 0; poll < 32; poll++) t.mock.timers.tick(POLL_MS);
		} finally {
			recorder.emit({ type: "session_shutdown", reason: "quit" }, ctx);
		}

		assert.deepEqual(
			recorder.sentMessages
				.filter((sent) => sent.message.customType === ATTENTION_ALERT_MESSAGE_TYPE)
				.map((sent) => [detailsOf(sent).id, detailsOf(sent).reason, sent.options]),
			[[parked.id, "parked", { triggerTurn: true }]],
		);
	});
});
