import { refuseWrapUpRestart } from "../support/wrap-up-restart.ts";
import { createDeadlineClock } from "../../src/child-run/watch/deadline-clock.ts";
import { watchSubagentWithRuntime } from "../../src/child-run/watch/interactive-watch.ts";
import {
	createAnswerWaitDeclaration,
	readAnswerWaitSidecar,
	writeAnswerWaitSidecar,
} from "../../src/messaging/questions/answer-wait-sidecar.ts";
import { writeSubagentExitSidecar } from "../../src/session/exit-sidecar.ts";
import type { RunningSubagent } from "../../src/types.ts";
import { afterEach, assert, createSessionFile, createTestDir, describe, it, rmSync } from "../support/index.ts";

const dirs: string[] = [];

function makeSession() {
	const dir = createTestDir();
	dirs.push(dir);

	return createSessionFile(dir, [{ type: "session", id: "sess", version: 3 }]);
}

function makeRunning(sessionFile: string, overrides: Partial<RunningSubagent> = {}) {
	const runningSubagent: RunningSubagent = {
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

	return runningSubagent;
}

void describe("interactive watcher idle clock during a declared wait", () => {
	afterEach(() => {
		for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
	});

	void it("counts a pane child's declared wait for the parent's answer as progress, up to its deadline", () => {
		const sessionFile = makeSession();

		const running = makeRunning(sessionFile, {
			timeoutBudget: { idleTimeoutSeconds: 60 },
			startTime: Date.now() - 5_000,
		});

		const deadlineAt = running.startTime + 30_000;

		const clock = createDeadlineClock(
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

	void it("counts a hold that began and ended between two looks of the idle clock as progress up to its end", () => {
		const sessionFile = makeSession();

		const running = makeRunning(sessionFile, {
			startTime: Date.now() - 60_000,
			timeoutBudget: { idleTimeoutSeconds: 3600 },
		});

		const clock = createDeadlineClock(
			running,
			() => {},
			() => {},
		);

		const declaration = createAnswerWaitDeclaration({
			PI_SUBAGENT_SESSION: sessionFile,
			PI_SUBAGENT_IDLE_TIMEOUT: "3600",
			PI_SUBAGENT_TIMEOUT_STARTED_AT: String(running.startTime),
		});

		declaration.begin("m-1a2b3c4d", Date.now() + 120_000);
		const beforeEnd = Date.now();
		declaration.end();
		const afterEnd = Date.now();
		clock.tick();
		clock.dispose();

		const credited = running.lastProgressAt ?? 0;
		assert.ok(credited >= beforeEnd && credited <= afterEnd, `the hold counts up to its end (${credited})`);
	});

	void it("does nothing on a tick after the clock was disposed", () => {
		const running = makeRunning(makeSession(), {
			startTime: Date.now() - 60_000,
			timeoutBudget: { idleTimeoutSeconds: 1 },
		});

		let expired = 0;

		const clock = createDeadlineClock(
			running,
			() => {
				expired += 1;
			},
			() => {},
		);

		clock.dispose();
		clock.tick();

		assert.equal(expired, 0);
		assert.equal(running.timeoutExpiry, undefined);
	});

	void it("discards the declaration a stopped pane child left behind", async () => {
		const sessionFile = makeSession();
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
			{
				restartForTimeoutWrapUp: refuseWrapUpRestart,
				cleanupNoSessionSessionFile() {},
				async closeRunningSurface() {},
			},
			new AbortController().signal,
		);

		assert.equal(readAnswerWaitSidecar(sessionFile), undefined, "the record ended with the run");
	});
});
