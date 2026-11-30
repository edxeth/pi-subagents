import {
	formatRosterLine,
	formatSummary,
	rosterDisplayRow,
	statusFingerprint,
	summaryDisplay,
} from "../child-observation.ts";
import type { ObservedChild } from "../child-state-health.ts";
import type { ChildJob, ChildStateRead, ChildStateSnapshot } from "../../session/child-state-sidecar.ts";
import { assert, createTestDir, describe, it, join } from "../../../test/support/index.ts";
import { childStateFixture, OBSERVATION_T0 } from "../../../test/support/observation-sessions.ts";

const MINUTE = 60_000;

const HOUR = 60 * MINUTE;

function child() {
	const observed: ObservedChild = {
		id: "a1b2",
		name: "builder",
		agent: "worker",
		mode: "background",
		startTime: OBSERVATION_T0 - 2 * HOUR,
		sessionFile: join(createTestDir(), "child.jsonl"),
	};

	return observed;
}

function ok(state: ChildStateSnapshot) {
	const read: ChildStateRead = { kind: "ok", raw: JSON.stringify(state), state };

	return read;
}

const NOW = OBSERVATION_T0 + 2 * HOUR;

const clock = { now: NOW, isProcessAlive: () => true };

const running: ChildJob = {
	id: "j-3f2a",
	command: "npm run build",
	state: "running",
	startedAt: NOW - (HOUR + 52 * MINUTE),
	logPath: "/h/artifacts/s/background-command/j-3f2a.log",
	output: "compiling 1\ncompiling 2\ncompiling 3\ncompiling 4\ncompiling 5\ncompiling 6\n",
	outputAt: NOW - 3000,
};

const passed: ChildJob = {
	id: "j-2b1c",
	command: "npm test",
	state: "exited",
	exitCode: 0,
	startedAt: NOW - 14 * MINUTE,
	endedAt: NOW - 10 * MINUTE,
	logPath: "/h/artifacts/s/background-command/j-2b1c.log",
};

const failed: ChildJob = {
	id: "j-1a0d",
	command: "npm run lint",
	state: "exited",
	exitCode: 1,
	startedAt: NOW - MINUTE - 12_000,
	endedAt: NOW - MINUTE,
	logPath: "/h/artifacts/s/background-command/j-1a0d.log",
};

function idleWithJobs(jobs: ChildJob[]) {
	return childStateFixture({ state: "idle", since: NOW - 5 * MINUTE, jobs });
}

void describe("a child's background jobs in subagent_status", () => {
	void it("summary: a jobs section after the running call, with the last output lines of a running job", () => {
		const text = formatSummary(child(), ok(idleWithJobs([running, passed, failed])), clock);

		assert.ok(
			text.includes(
				[
					"background jobs (1 running, 2 finished):",
					"⏵ job j-3f2a npm run build · running 112m 0s · last output 3s ago",
					"  | compiling 2",
					"  | compiling 3",
					"  | compiling 4",
					"  | compiling 5",
					"  | compiling 6",
					"✓ job j-2b1c npm test · exited 0 after 4m 0s · ended 10m 0s ago",
					"✗ job j-1a0d npm run lint · exited 1 after 12s · ended 1m 0s ago",
				].join("\n"),
			),
			text,
		);
	});

	void it("summary: an idle child with a running job says so instead of a bare idle", () => {
		const text = formatSummary(child(), ok(idleWithJobs([running])), clock);

		assert.ok(text.includes("state: idle since 5m 0s ago · 1 background job still running"), text);
	});

	void it("summary: names the open call for a job's log and the call that searches it", () => {
		const text = formatSummary(child(), ok(idleWithJobs([running])), clock);

		assert.ok(text.includes('subagent_status({ who: "a1b2", open: "j-3f2a" })'), text);
		assert.ok(text.includes('subagent_status({ who: "a1b2", open: "j-3f2a", search: "<pattern>" })'), text);
	});

	void it("summary: says how a job ended when it did not exit by itself", () => {
		const jobs: ChildJob[] = [
			{ ...passed, id: "j-0001", state: "stopped", exitCode: null, signal: "SIGTERM" },
			{ ...passed, id: "j-0002", state: "timed-out", exitCode: null },
			{ ...passed, id: "j-0003", state: "failed", error: "spawn ENOENT" },
			{ ...passed, id: "j-0004", state: "exited", exitCode: null, signal: "SIGKILL" },
		];

		const text = formatSummary(child(), ok(idleWithJobs(jobs)), clock);

		assert.ok(text.includes("✗ job j-0001 npm test · stopped after 4m 0s · ended 10m 0s ago"), text);
		assert.ok(text.includes("✗ job j-0002 npm test · timed out after 4m 0s · ended 10m 0s ago"), text);
		assert.ok(text.includes("✗ job j-0003 npm test · failed to start: spawn ENOENT · ended 10m 0s ago"), text);
		assert.ok(text.includes("✗ job j-0004 npm test · ended by SIGKILL after 4m 0s · ended 10m 0s ago"), text);
	});

	void it("summary: a running job that has not printed says so", () => {
		const quiet: ChildJob = { ...running, output: undefined, outputAt: undefined };

		assert.ok(
			formatSummary(child(), ok(idleWithJobs([quiet])), clock).includes(
				"⏵ job j-3f2a npm run build · running 112m 0s · no output yet",
			),
		);
	});

	void it("summary: jobs of a child whose process is gone are last known facts", () => {
		const text = formatSummary(child(), ok(idleWithJobs([running])), { now: NOW, isProcessAlive: () => false });

		assert.ok(text.includes("background jobs (last known):"), text);
		assert.ok(!text.includes("still running"), text);
	});

	void it("roster: counts the running jobs", () => {
		const line = formatRosterLine(child(), ok(idleWithJobs([running, passed])), clock);

		assert.equal(line, "builder [a1b2] (worker) · idle 5m 0s · 1 job running · background");
		assert.match(
			rosterDisplayRow(child(), ok(idleWithJobs([running, running])), clock).text,
			/^idle 5m 0s · 2 jobs running · /,
		);
	});

	void it("a job's new output or end is progress, so repeated status calls are not called unchanged", () => {
		const before = statusFingerprint(child(), ok(idleWithJobs([running])), clock);

		const printed = statusFingerprint(
			child(),
			ok(idleWithJobs([{ ...running, outputAt: NOW, outputRevision: 1 }])),
			clock,
		);

		const ended = statusFingerprint(child(), ok(idleWithJobs([{ ...running, state: "exited" }])), clock);

		assert.notEqual(printed, before);
		assert.notEqual(ended, before);
	});

	void it("display: a job's cut output starts at a line start, after a marked cut (live status finding 6)", () => {
		const cut: ChildJob = {
			...running,
			output: "…hecksum ok\nline 2: checksum ok\nline 3: checksum ok\n",
			outputCut: true,
		};

		const whole: ChildJob = { ...running, output: "…starts so\nline 2\n" };
		const display = summaryDisplay(child(), ok(idleWithJobs([cut, whole])), clock);
		const [cutRows, wholeRows] = display.kind === "summary" ? (display.jobs ?? []).map((job) => job.output) : [];

		assert.deepEqual(cutRows?.slice(1), ["line 2: checksum ok", "line 3: checksum ok"]);
		assert.ok(cutRows?.[0].startsWith("…") && !cutRows[0].includes("hecksum"), cutRows?.[0] ?? "none");
		assert.deepEqual(wholeRows, ["…starts so", "line 2"], "an uncut log keeps its first line");
	});

	void it("gives the parent a title of 41 emoji whole, never cut inside a UTF-16 pair", () => {
		const title = "\u{1F47E}".repeat(41);
		const text = formatSummary(child(), ok(idleWithJobs([{ ...running, title }])), clock);

		assert.ok(text.includes(`job j-3f2a (${title}): npm run build`), text);
		assert.equal(/[\ud800-\udbff](?![\udc00-\udfff])/.test(text), false, "no lone high surrogate");
	});

	void it("names a job with its title in the summary text and the display rows, and a job without one as before", () => {
		const titled: ChildJob = { ...running, title: "Production build", output: undefined };
		const text = formatSummary(child(), ok(idleWithJobs([titled, passed])), clock);

		assert.ok(
			text.includes("⏵ job j-3f2a (Production build): npm run build · running 112m 0s · last output 3s ago"),
			text,
		);
		assert.ok(text.includes("✓ job j-2b1c npm test · exited 0 after 4m 0s · ended 10m 0s ago"), text);
		const display = summaryDisplay(child(), ok(idleWithJobs([titled, passed])), clock);

		assert.equal(display.kind, "summary");

		if (display.kind !== "summary") return;
		assert.deepEqual(
			display.jobs?.map((job) => [job.id, job.title]),
			[
				["j-3f2a", "Production build"],
				["j-2b1c", undefined],
			],
		);
		assert.equal(Object.hasOwn(display.jobs?.[1] ?? {}, "title"), false, "no title field for a job without one");
	});

	void it("display: the headline of an idle child counts its running jobs, and each job is a row", () => {
		const display = summaryDisplay(child(), ok(idleWithJobs([running, failed])), clock);

		assert.equal(display.kind, "summary");

		if (display.kind !== "summary") return;
		assert.equal(display.headline, "idle 5m 0s · 1 job running");
		assert.deepEqual(display.jobs, [
			{
				id: "j-3f2a",
				state: "running",
				call: { tool: "job", code: "npm run build", language: "bash" },
				note: "running 112m 0s · last output 3s ago",
				output: ["compiling 1", "compiling 2", "compiling 3", "compiling 4", "compiling 5", "compiling 6"],
			},
			{
				id: "j-1a0d",
				state: "error",
				call: { tool: "job", code: "npm run lint", language: "bash" },
				note: "exited 1 after 12s · ended 1m 0s ago",
				output: undefined,
			},
		]);
		assert.equal(
			summaryDisplay(child(), ok(idleWithJobs([running, running])), clock).headline,
			"idle 5m 0s · 2 jobs running",
		);
	});
});
