import type { SessionShutdownEvent, SessionStartEvent } from "@earendil-works/pi-coding-agent";
import { chmodSync, mkdirSync, readFileSync, rmSync } from "node:fs";
import { dirname } from "node:path";
import type { BackgroundJob } from "../../jobs/background-jobs.ts";
import {
	type ChildStateSnapshot,
	getChildStateSidecarPath,
	readChildStateSidecar,
	writeChildStateSidecar,
} from "../child-state-sidecar.ts";
import type { ChildJobSource } from "../child-state-recorder.ts";
import { assert, createTestDir, describe, it, join, writeFileSync } from "../../../test/support/index.ts";
import { extensionContext } from "../../../test/support/extension-context.ts";
import { ExtensionRecorder } from "../../../test/support/extension-recorder.ts";
import { recordChildState } from "../../../test/support/recorded-child-state.ts";

const T0 = 1_800_000_000_000;

class FakeJobs implements ChildJobSource {
	jobs: BackgroundJob[] = [];
	listeners = new Set<() => void>();
	dir = createTestDir();

	list() {
		return this.jobs;
	}

	subscribe(listener: () => void) {
		this.listeners.add(listener);

		return () => {
			this.listeners.delete(listener);
		};
	}

	emit() {
		for (const listener of this.listeners) listener();
	}

	start(id: string, command: string, startedAt: number, title?: string) {
		const logPath = join(this.dir, "background-command", `${id}.log`);
		mkdirSync(join(this.dir, "background-command"), { recursive: true });
		writeFileSync(logPath, "");
		const job: BackgroundJob = { id, command, cwd: "/", logPath, startedAt, state: "running", logCuts: 0 };

		if (title !== undefined) job.title = title;
		this.jobs.push(job);
		this.emit();

		return job;
	}

	print(job: BackgroundJob, text: string, at: number) {
		writeFileSync(job.logPath, text, { flag: "a" });
		job.outputAt = at;
		job.outputRevision = (job.outputRevision ?? 0) + 1;
		this.emit();
	}

	end(job: BackgroundJob, state: Exclude<BackgroundJob["state"], "running">, exitCode: number | null, at: number) {
		job.state = state;
		job.exitCode = exitCode;
		job.endedAt = at;
		this.emit();
	}
}

function sessionStart() {
	return { type: "session_start", reason: "startup" } satisfies SessionStartEvent;
}

function setup() {
	const dir = createTestDir();
	const sessionFile = join(dir, "child.jsonl");
	writeFileSync(sessionFile, "");
	const jobs = new FakeJobs();
	const recorder = new ExtensionRecorder();
	recordChildState(recorder.api, sessionFile, { jobs });
	const ctx = extensionContext();
	recorder.emit(sessionStart(), ctx);

	return { sessionFile, jobs, recorder, ctx };
}

function readState(sessionFile: string) {
	const read = readChildStateSidecar(sessionFile);

	if (read.kind !== "ok") throw new Error(`state file unreadable: ${JSON.stringify(read)}`);

	return read.state satisfies ChildStateSnapshot;
}

void describe("child state file: background jobs (jobs in subagent_status)", () => {
	void it("records a started job with its id, command, state, start time and log path, on the job event alone", (t) => {
		t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: T0 });
		const { sessionFile, jobs } = setup();

		t.mock.timers.tick(1000);
		const job = jobs.start("j-3f2a", "npm run build", T0 + 1000);
		t.mock.timers.tick(1000);
		const state = readState(sessionFile);

		assert.deepEqual(state.jobs, [
			{ id: "j-3f2a", command: "npm run build", state: "running", startedAt: T0 + 1000, logPath: job.logPath },
		]);
		assert.equal(state.lastActivityAt, T0, "a job event is not the child's own activity");
	});

	void it("records a job's title when it has one", (t) => {
		t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: T0 });
		const { sessionFile, jobs } = setup();

		jobs.start("j-3f2a", "php -S localhost:8000", T0, "PHP dev server");
		t.mock.timers.tick(1000);

		assert.deepEqual(
			readState(sessionFile).jobs?.map((job) => [job.id, job.title]),
			[["j-3f2a", "PHP dev server"]],
		);
	});

	void it("records the last 2 KB of a job's output and when it last printed, read from its log", (t) => {
		t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: T0 });
		const { sessionFile, jobs } = setup();
		const job = jobs.start("j-0001", "make", T0);

		t.mock.timers.tick(1000);
		jobs.print(job, "step 1\n", T0 + 1000);
		t.mock.timers.tick(1000);
		assert.equal(readState(sessionFile).jobs?.[0].output, "step 1\n");
		assert.equal(readState(sessionFile).jobs?.[0].outputAt, T0 + 1000);

		jobs.print(job, `${"é".repeat(2000)}\nstep 2\n`, T0 + 2000);
		t.mock.timers.tick(1000);
		const [recorded] = readState(sessionFile).jobs ?? [];

		assert.equal(Buffer.byteLength(recorded.output ?? "") <= 2048, true);
		assert.ok(recorded.output?.startsWith("…"), "a cut tail starts with a marker");
		assert.ok(recorded.output?.endsWith("\nstep 2\n"));
		assert.ok(!recorded.output?.includes("\ufffd"), "the cut never splits a character");
		assert.equal(recorded.outputAt, T0 + 2000);
	});

	void it("records the end of a job: its state, end time, exit code and its final output", (t) => {
		t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: T0 });
		const { sessionFile, jobs } = setup();
		const ok = jobs.start("j-0001", "npm test", T0);
		const failing = jobs.start("j-0002", "npm run lint", T0);
		const killed = jobs.start("j-0003", "sleep 99", T0);

		t.mock.timers.tick(4000);
		writeFileSync(ok.logPath, "all passed\n");
		jobs.end(ok, "exited", 0, T0 + 4000);
		jobs.end(failing, "exited", 1, T0 + 4000);
		jobs.end(killed, "stopped", null, T0 + 4000);
		t.mock.timers.tick(1000);
		const recorded = readState(sessionFile).jobs ?? [];

		assert.deepEqual(
			recorded.map((job) => [job.id, job.state, job.exitCode, job.endedAt]),
			[
				["j-0001", "exited", 0, T0 + 4000],
				["j-0002", "exited", 1, T0 + 4000],
				["j-0003", "stopped", null, T0 + 4000],
			],
		);
		assert.equal(recorded[0].output, "all passed\n", "output written just before the end is read at the end");
	});

	void it("keeps every running job and only the last 5 finished ones, newest first after the running ones", (t) => {
		t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: T0 });
		const { sessionFile, jobs } = setup();
		const running = jobs.start("j-00aa", "serve", T0);

		for (let n = 1; n <= 7; n++) {
			const job = jobs.start(`j-000${n}`, `job ${n}`, T0 + n);
			jobs.end(job, "exited", 0, T0 + 100 + n);
		}

		t.mock.timers.tick(1000);

		assert.deepEqual(
			readState(sessionFile).jobs?.map((job) => job.id),
			[running.id, "j-0007", "j-0006", "j-0005", "j-0004", "j-0003"],
		);
	});

	void it("cuts a long command at 2 KB with a marker", (t) => {
		t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: T0 });
		const { sessionFile, jobs } = setup();

		jobs.start("j-0001", `echo ${"x".repeat(3000)}`, T0);
		t.mock.timers.tick(1000);
		const command = readState(sessionFile).jobs?.[0].command ?? "";

		assert.equal(Buffer.byteLength(command), 2048);
		assert.ok(command.endsWith("…"));
	});

	void it("writes job output at most twice a second, the state file's existing write rate", (t) => {
		t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: T0 });
		const { sessionFile, jobs } = setup();
		const job = jobs.start("j-0001", "yes", T0);
		t.mock.timers.tick(1000);
		jobs.print(job, "a\n", T0 + 1000);
		const first = readState(sessionFile).updatedAt;

		for (let n = 1; n <= 4; n++) {
			t.mock.timers.tick(100);
			jobs.print(job, "b\n", T0 + 1000 + n * 100);
			assert.equal(readState(sessionFile).updatedAt, first, `no write ${n * 100} ms after the last one`);
		}

		t.mock.timers.tick(100);
		assert.equal(readState(sessionFile).updatedAt, T0 + 1500);
		assert.equal(readState(sessionFile).jobs?.[0].outputAt, T0 + 1400);
	});

	void it("stops listening to job events at a reload, whose next session records its own", (t) => {
		t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: T0 });
		const { jobs, recorder, ctx } = setup();

		recorder.emit({ type: "session_shutdown", reason: "reload" } satisfies SessionShutdownEvent, ctx);

		assert.equal(jobs.listeners.size, 0);
	});

	void it("never throws into the job registry when the state file cannot be written", (t) => {
		t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: T0 });
		const { sessionFile, jobs } = setup();

		t.mock.timers.tick(1000);
		chmodSync(dirname(sessionFile), 0o500);
		t.after(() => chmodSync(dirname(sessionFile), 0o700));

		assert.doesNotThrow(
			() => jobs.start("j-0001", "make", T0 + 1000),
			"a job event comes from the job's exit or its log check",
		);
	});

	void it("follows the child again once the state file can be written, after a write that failed", (t) => {
		t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: T0 });
		const { sessionFile, jobs } = setup();

		t.mock.timers.tick(1000);
		chmodSync(dirname(sessionFile), 0o500);
		t.after(() => chmodSync(dirname(sessionFile), 0o700));
		jobs.start("j-0001", "make", T0 + 1000);
		chmodSync(dirname(sessionFile), 0o700);
		t.mock.timers.tick(1000);
		jobs.start("j-0002", "make test", T0 + 2000);

		assert.deepEqual(
			readState(sessionFile).jobs?.map((recorded) => recorded.id),
			["j-0001", "j-0002"],
		);
	});

	void it("records a job whose log cannot be read, without its output", (t) => {
		t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: T0 });
		const { sessionFile, jobs } = setup();
		const job = jobs.start("j-0001", "make", T0);

		rmSync(job.logPath);
		mkdirSync(job.logPath);
		job.outputAt = T0;
		t.mock.timers.tick(1000);
		jobs.emit();

		assert.deepEqual(
			readState(sessionFile).jobs?.map((recorded) => [recorded.id, recorded.output]),
			[["j-0001", undefined]],
		);
	});

	void it("records a job's own time limit (a parked child's alert waits for the earliest one), and reads a malformed one as no limit without dropping the job", (t) => {
		t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: T0 });
		const { sessionFile, jobs } = setup();
		const job = jobs.start("j-0001", "sleep 600", T0);
		job.timeLimitMs = 600_000;
		jobs.start("j-0002", "npm run dev", T0);
		t.mock.timers.tick(1000);

		const state = readState(sessionFile);
		assert.deepEqual(
			state.jobs?.map((recorded) => [recorded.id, recorded.timeLimitMs]),
			[
				["j-0001", 600_000],
				["j-0002", undefined],
			],
		);

		for (const malformed of [0, -5, "600000", null]) {
			writeChildStateSidecar(sessionFile, state);
			const path = getChildStateSidecarPath(sessionFile);
			const raw = JSON.parse(readFileSync(path, "utf8"));
			raw.jobs[0].timeLimitMs = malformed;
			writeFileSync(path, JSON.stringify(raw));

			assert.deepEqual(
				readState(sessionFile).jobs?.map((recorded) => [recorded.id, recorded.timeLimitMs]),
				[
					["j-0001", undefined],
					["j-0002", undefined],
				],
				JSON.stringify(malformed),
			);
		}
	});

	void it("leaves the jobs field out when the child never started a job", (t) => {
		t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: T0 });
		const { sessionFile } = setup();

		assert.equal(readState(sessionFile).jobs, undefined);
	});
});
