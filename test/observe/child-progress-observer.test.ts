import { mkdirSync, utimesSync, writeFileSync } from "node:fs";
import { observeAnswerWait, observeProgressSidecar } from "../../src/child-run/timeout/child-progress.ts";
import { writeAnswerWaitSidecar } from "../../src/messaging/questions/answer-wait-sidecar.ts";
import { writeSubagentProgressSidecar } from "../../src/session/progress-sidecar.ts";
import type { RunningSubagent } from "../../src/types.ts";
import { afterEach, assert, createTestDir, describe, it, join, rmSync } from "../support/index.ts";

const dirs: string[] = [];

function makeDir() {
	const dir = createTestDir();
	dirs.push(dir);

	return dir;
}

function makeRunning(sessionFile: string) {
	const runningSubagent: RunningSubagent = {
		id: "observed-child",
		name: "observed-child",
		task: "Work",
		mode: "background",
		executionState: "running",
		deliveryState: "detached",
		parentClosePolicy: "terminate",
		async: true,
		startTime: 0,
		sessionFile,
	};

	return runningSubagent;
}

void describe("child progress observation", () => {
	afterEach(() => {
		for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
	});

	void describe("progress sidecar", () => {
		void it("treats a changed nested-tool stamp as progress after the baseline observation", () => {
			const sessionFile = join(makeDir(), "child.jsonl");
			const running = makeRunning(sessionFile);

			observeProgressSidecar(running, 1000);
			assert.equal(running.progressStamp, "", "no sidecar yet is an empty baseline");

			writeSubagentProgressSidecar(sessionFile, "call:1");
			observeProgressSidecar(running, 2000);
			assert.equal(running.progressStamp, "call:1");
			assert.equal(running.lastProgressAt, 2000);

			observeProgressSidecar(running, 3000);
			assert.equal(running.lastProgressAt, 2000, "an unchanged stamp is not progress");
		});

		void it("dates a changed stamp by the time the child recorded in it, not by when the parent looked", () => {
			const sessionFile = join(makeDir(), "child.jsonl");
			const running = makeRunning(sessionFile);
			observeProgressSidecar(running, 1000);

			writeSubagentProgressSidecar(sessionFile, "42:1:3000");
			observeProgressSidecar(running, 9000);

			assert.equal(running.lastProgressAt, 3000);
		});

		void it("ignores the stamp file's modification time, which a file server's lagging clock sets", () => {
			const sessionFile = join(makeDir(), "child.jsonl");
			const running = makeRunning(sessionFile);
			observeProgressSidecar(running, 1000);

			writeSubagentProgressSidecar(sessionFile, "42:1");
			utimesSync(`${sessionFile}.progress`, new Date(1), new Date(1));
			observeProgressSidecar(running, 9000);

			assert.equal(running.lastProgressAt, 9000, "a stamp without a time counts at the look");
		});

		void it("never dates a stamp after the parent's look", () => {
			const sessionFile = join(makeDir(), "child.jsonl");
			const running = makeRunning(sessionFile);
			observeProgressSidecar(running, 1000);

			writeSubagentProgressSidecar(sessionFile, "42:1:50000");
			observeProgressSidecar(running, 9000);

			assert.equal(running.lastProgressAt, 9000);
		});

		void it("ignores a sidecar that cannot be read instead of failing supervision", () => {
			const sessionFile = join(makeDir(), "child.jsonl");
			const running = makeRunning(sessionFile);

			observeProgressSidecar(running, 1000);
			mkdirSync(`${sessionFile}.progress`);

			assert.doesNotThrow(() => observeProgressSidecar(running, 2000));
			assert.equal(running.progressStamp, "", "the unreadable stamp changes nothing");
			assert.equal(running.lastProgressAt, undefined);
		});
	});

	void describe("declared answer wait", () => {
		void it("credits the child's declared wait as progress until its deadline, from the first observation", () => {
			const sessionFile = join(makeDir(), "child.jsonl");
			const running = { ...makeRunning(sessionFile), startTime: 500 };

			observeAnswerWait(running, 1000);
			assert.equal(running.lastProgressAt, undefined, "no declaration, no credit");

			writeAnswerWaitSidecar(sessionFile, { questionId: "m-1a2b3c4d", deadlineAt: 5000, runStartedAt: 500 });
			observeAnswerWait(running, 2000);
			assert.equal(running.lastProgressAt, 2000);

			observeAnswerWait(running, 9000);
			assert.equal(running.lastProgressAt, 5000, "the credit stops at the declared deadline");
		});

		void it("ignores a declaration it cannot read instead of failing supervision", () => {
			const sessionFile = join(makeDir(), "child.jsonl");
			const running = makeRunning(sessionFile);

			writeFileSync(`${sessionFile}.wait`, "{ not a wait");
			assert.doesNotThrow(() => observeAnswerWait(running, 2000));
			assert.equal(running.lastProgressAt, undefined, "an unreadable declaration credits nothing");
		});
	});
});
