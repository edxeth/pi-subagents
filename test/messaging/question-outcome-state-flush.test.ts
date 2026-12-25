import { writeFileSync } from "node:fs";
import type { BackgroundJob } from "../../src/jobs/background-jobs.ts";
import { readChildStateSidecar } from "../../src/child-state/child-state-sidecar.ts";
import { type ChildJobSource, installChildStateRecorder } from "../../src/child-state/child-state-recorder.ts";
import { RECORDED_SESSION_WORK } from "../../src/jobs/recorded-session-work.ts";
import { installQuestionOutcome } from "../../src/messaging/questions/question-outcome.ts";
import { PAST_FORCED_EXIT_MS, QUESTION } from "../support/child-question.ts";
import { assert, createTestDir, describe, it, join } from "../support/index.ts";
import { extensionContext } from "../support/extension-context.ts";
import { ExtensionRecorder } from "../support/extension-recorder.ts";

void describe("the forced exit after ask-and-end writes the child's state file first (job review F4)", () => {
	void it("a job that ended inside the write throttle is recorded as ended when the process exits", (t) => {
		t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: 1_800_000_000_000 });
		const dir = createTestDir();
		const sessionFile = join(dir, "child.jsonl");
		const logPath = join(dir, "j-0001.log");
		writeFileSync(logPath, "");

		const job: BackgroundJob = {
			id: "j-0001",
			command: "make",
			cwd: dir,
			logPath,
			startedAt: Date.now(),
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

		const recorder = new ExtensionRecorder();
		installChildStateRecorder(
			recorder.api,
			{ ...RECORDED_SESSION_WORK, jobs: source },
			{ PI_SUBAGENT_SESSION: sessionFile },
		);
		const states: string[] = [];

		const exit = () => {
			const read = readChildStateSidecar(sessionFile);
			states.push(read.kind === "ok" ? (read.state.jobs?.[0]?.state ?? "none") : read.kind);
		};

		const deps = {
			writeExitSignal: () => "accepted" as const,
			requestShutdown: () => {},
			getOutputTokens: () => 0,
			jobs: { any: () => false, stopForExit: async () => {}, reopen: () => {}, stopBackstopMs: 5000 },
			exit,
		};

		const outcome = installQuestionOutcome(recorder.api, deps, { autoExit: true, isInteractive: false });
		recorder.emit({ type: "session_start", reason: "startup" }, extensionContext());

		const jobEvent = () => {
			for (const listener of listeners) listener();
		};

		t.mock.timers.tick(300);
		outcome.askAndEnd({ id: "m-0a0b0c0d", body: QUESTION }, "the parent waits for this child", { shutdown: () => {} });
		t.mock.timers.tick(PAST_FORCED_EXIT_MS - 150);
		jobEvent();
		job.state = "exited";
		job.exitCode = 0;
		job.endedAt = Date.now();
		jobEvent();
		t.mock.timers.tick(150);

		assert.deepEqual(states, ["exited"]);
	});
});
