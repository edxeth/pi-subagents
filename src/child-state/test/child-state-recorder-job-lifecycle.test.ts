import { mkdirSync, writeFileSync } from "node:fs";
import { adoptJob } from "../../jobs/adopted-jobs.ts";
import { type BackgroundJob, noteJobOutput, reopenJobAdmission, stopAllJobs } from "../../jobs/background-jobs.ts";
import { readChildStateSidecar } from "../child-state-sidecar.ts";
import { type ChildJobSource, flushChildState, installChildStateRecorder } from "../child-state-recorder.ts";
import { RECORDED_SESSION_WORK } from "../../jobs/recorded-session-work.ts";
import { assert, createTestDir, describe, it, join } from "../../../test/support/index.ts";
import { extensionContext } from "../../../test/support/extension-context.ts";
import { ExtensionRecorder } from "../../../test/support/extension-recorder.ts";

const T0 = 1_800_000_000_000;

function recorded(sessionFile: string) {
	const read = readChildStateSidecar(sessionFile);

	return read.kind === "ok" ? read.state.jobs : undefined;
}

function child(source: ChildJobSource = RECORDED_SESSION_WORK.jobs) {
	const dir = createTestDir();
	const sessionFile = join(dir, "child.jsonl");
	const recorder = new ExtensionRecorder();
	installChildStateRecorder(
		recorder.api,
		{ ...RECORDED_SESSION_WORK, jobs: source },
		{ PI_SUBAGENT_SESSION: sessionFile },
	);
	recorder.emit({ type: "session_start", reason: "startup" }, extensionContext());
	mkdirSync(join(dir, "background-command"));

	return { dir, sessionFile, recorder };
}

void describe("child state file: a job's last record survives the end of the session (job review F4, F5)", () => {
	void it("a job that ended just before a forced exit is written as ended by the exit's flush (F4)", async (t) => {
		t.after(async () => {
			reopenJobAdmission();
			await stopAllJobs();
		});
		t.mock.timers.enable({ apis: ["setTimeout"] });
		const { dir, sessionFile, recorder } = child();

		const adopted = adoptJob({
			command: "make",
			cwd: dir,
			logPathFor: (id) => join(dir, "background-command", `${id}.log`),
			abort: () => {},
			onEnd: () => {},
		});

		adopted.settle({ exitCode: 0 });
		await stopAllJobs();
		flushChildState(recorder.api);

		assert.deepEqual(
			recorded(sessionFile)?.map((job) => job.state),
			["exited"],
		);
	});

	void it("a quit after the registry forgot its jobs keeps their last records (F4)", async (t) => {
		t.after(async () => {
			reopenJobAdmission();
			await stopAllJobs();
		});
		const { dir, sessionFile, recorder } = child();

		const adopted = adoptJob({
			command: "make",
			cwd: dir,
			logPathFor: (id) => join(dir, "background-command", `${id}.log`),
			abort: () => {},
			onEnd: () => {},
		});

		adopted.settle({ exitCode: 0 });
		await stopAllJobs();
		recorder.emit({ type: "session_shutdown", reason: "quit" }, extensionContext());

		assert.deepEqual(
			recorded(sessionFile)?.map((job) => job.state),
			["exited"],
		);
	});

	void it("a job that ends after the quit's write is still written as ended (F4)", (t) => {
		t.after(async () => {
			reopenJobAdmission();
			await stopAllJobs();
		});
		const { dir, sessionFile, recorder } = child();

		const adopted = adoptJob({
			command: "make",
			cwd: dir,
			logPathFor: (id) => join(dir, "background-command", `${id}.log`),
			abort: () => {},
			onEnd: () => {},
		});

		recorder.emit({ type: "session_shutdown", reason: "quit" }, extensionContext());
		adopted.settle({ exitCode: 3 });

		assert.deepEqual(
			recorded(sessionFile)?.map((job) => job.exitCode),
			[3],
		);
	});

	void it("two outputs in the same millisecond record the second (F5)", (t) => {
		t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: T0 });
		const dir = createTestDir();
		const logPath = join(dir, "j-0001.log");
		writeFileSync(logPath, "");

		const job: BackgroundJob = {
			id: "j-0001",
			command: "make",
			cwd: dir,
			logPath,
			startedAt: T0,
			state: "running",
			logCuts: 0,
		};

		const listeners = new Set<() => void>();

		const source: ChildJobSource = {
			list: () => [job],
			subscribe: (listener) => {
				listeners.add(listener);

				return () => listeners.delete(listener);
			},
		};

		const { sessionFile } = child(source);

		const output = (text: string) => {
			writeFileSync(logPath, text);
			noteJobOutput(job);

			for (const listener of listeners) listener();
		};

		t.mock.timers.tick(1000);
		output("first");
		output("second");
		t.mock.timers.tick(1000);

		assert.equal(recorded(sessionFile)?.[0]?.output, "second");
		assert.equal(recorded(sessionFile)?.[0]?.outputRevision, 2);
	});
});
