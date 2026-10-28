import { createInteractiveDeadlineClock } from "../../src/runtime/interactive-deadline-clock.ts";
import { watchSubagentWithRuntime } from "../../src/runtime/interactive-watch.ts";
import { readAnswerWaitSidecar, writeAnswerWaitSidecar } from "../../src/session/answer-wait-sidecar.ts";
import { writeSubagentExitSidecar } from "../../src/session/exit-sidecar.ts";
import type { RunningSubagent } from "../../src/types.ts";
import {
	afterEach,
	assert,
	beforeEach,
	createSessionFile,
	createTestDir,
	describe,
	it,
	rmSync,
} from "../support/index.ts";

/**
 * The interactive clock during a pane child's declared wait for its parent's
 * answer (`src/session/answer-wait-sidecar.ts`; ADR 0006, "Questions"): an
 * auto-exit child that holds its pane open produces nothing, but it declared
 * the hold and its deadline, so the hold counts as progress; and the record a
 * stopped pane child left behind ends with its run.
 */

const dirs: string[] = [];

let savedMux: string | undefined;

function makeSession(): string {
	const dir = createTestDir();
	dirs.push(dir);

	return createSessionFile(dir, [{ type: "session", id: "sess", version: 3 }]);
}

function makeRunning(sessionFile: string, overrides: Partial<RunningSubagent> = {}): RunningSubagent {
	return {
		id: "pane-child",
		name: "pane-child",
		task: "Ask, then hold for the answer",
		mode: "interactive",
		executionState: "running",
		deliveryState: "detached",
		parentClosePolicy: "terminate",
		async: true,
		startTime: Date.now(),
		sessionFile,
		surface: "pi-subagents-nonexistent-surface",
		...overrides,
	};
}

void describe("interactive watcher idle clock during a declared wait", () => {
	beforeEach(() => {
		savedMux = process.env.PI_SUBAGENT_MUX;
		// Pin the backend away from zellij so the file-polling branch is not taken
		// on a machine that happens to have zellij installed.
		process.env.PI_SUBAGENT_MUX = "tmux";
	});

	afterEach(() => {
		if (savedMux == null) delete process.env.PI_SUBAGENT_MUX;
		else process.env.PI_SUBAGENT_MUX = savedMux;

		for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
	});

	void it("counts a pane child's declared wait for the parent's answer as progress, up to its deadline", () => {
		// An interactive auto-exit child holds its pane open for the answer and produces nothing while it waits.
		const sessionFile = makeSession();

		// The run started a while ago: the credit reaches the tick's instant, which lies after the start.
		const running = makeRunning(sessionFile, {
			timeoutBudget: { idleTimeoutSeconds: 60 },
			startTime: Date.now() - 5_000,
		});

		const deadlineAt = running.startTime + 30_000;

		const clock = createInteractiveDeadlineClock(
			running,
			() => {},
			() => {},
		);

		clock.tick();
		assert.equal(running.lastProgressAt, undefined, "no declaration, no progress");

		writeAnswerWaitSidecar(sessionFile, { questionId: "m-1a2b3c4d", deadlineAt, runStartedAt: running.startTime });
		clock.tick();
		clock.dispose();

		const credited = running.lastProgressAt ?? 0;
		assert.ok(credited > running.startTime && credited <= deadlineAt, `the hold counts as progress (${credited})`);
	});

	void it("discards the declaration a stopped pane child left behind", async () => {
		const sessionFile = makeSession();
		// The pane was killed on its budget while it held for the answer; its declaration outlived it.
		writeSubagentExitSidecar(sessionFile, { type: "done" });

		const running = makeRunning(sessionFile, {
			timeoutBudget: { idleTimeoutSeconds: 5 },
			timeoutExpiry: { kind: "idle-timeout", seconds: 5 },
		});

		writeAnswerWaitSidecar(sessionFile, {
			questionId: "m-1a2b3c4d",
			deadlineAt: running.startTime + 600_000,
			runStartedAt: running.startTime,
		});

		await watchSubagentWithRuntime(
			running,
			{ cleanupNoSessionSessionFile() {}, async closeRunningSurface() {} },
			new AbortController().signal,
		);

		assert.equal(readAnswerWaitSidecar(sessionFile), undefined, "the record ended with the run");
	});
});
