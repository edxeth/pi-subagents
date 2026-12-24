import { appendFileSync, mkdirSync, renameSync, utimesSync, writeFileSync } from "node:fs";
import {
	observeAnswerWait,
	observeProgressSidecar,
	observeSessionGrowth,
} from "../../src/observe/child-progress-observer.ts";
import { readEntriesAfter } from "../../src/session/session.ts";
import { writeAnswerWaitSidecar } from "../../src/messaging/questions/answer-wait-sidecar.ts";
import { writeSubagentProgressSidecar } from "../../src/session/progress-sidecar.ts";
import { checkSubagentTimeout } from "../../src/child-run/timeout/timeout-budget.ts";
import { SubagentWidgetManager } from "../../src/panel/widget.ts";
import type { RunningSubagent } from "../../src/types.ts";
import { afterEach, assert, createSessionFile, createTestDir, describe, it, join, rmSync } from "../support/index.ts";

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

function appendMessage(sessionFile: string, role: string) {
	appendFileSync(
		sessionFile,
		`${JSON.stringify({ type: "message", id: `${role}-entry`, message: { role, content: [{ type: "text", text: "x" }] } })}\n`,
	);
}

void describe("child progress observation", () => {
	afterEach(() => {
		for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
	});

	void describe("session growth", () => {
		void it("reports no transcript and records nothing while the session file does not exist", () => {
			const running = makeRunning(join(makeDir(), "missing.jsonl"));

			assert.equal(observeSessionGrowth(running, 1000), false);
			assert.equal(running.lastProgressAt, undefined);
		});

		void it("takes a baseline first, then counts only child-produced growth as progress", () => {
			const sessionFile = createSessionFile(makeDir(), [{ type: "session", id: "sess", version: 3 }]);
			const running = makeRunning(sessionFile);

			assert.equal(observeSessionGrowth(running, 1000), true);
			assert.equal(running.lastProgressAt, undefined, "the launch header is not progress");

			appendMessage(sessionFile, "user");
			assert.equal(observeSessionGrowth(running, 2000), true);
			assert.equal(running.lastProgressAt, undefined, "a prompt the runtime wrote is not child progress");

			appendMessage(sessionFile, "assistant");
			assert.equal(observeSessionGrowth(running, 3000), true);
			assert.equal(running.lastProgressAt, 3000);
		});

		void it("does not count a transcript that grew in bytes without gaining entries as child progress", () => {
			const sessionFile = createSessionFile(makeDir(), [{ type: "session", id: "sess", version: 3 }]);
			const running = makeRunning(sessionFile);
			appendMessage(sessionFile, "user");
			appendMessage(sessionFile, "assistant");
			assert.equal(observeSessionGrowth(running, 1000), true);

			writeFileSync(
				sessionFile,
				`${JSON.stringify({ type: "session", id: "sess", version: 3, padding: "x".repeat(500) })}\n` +
					`${JSON.stringify({ type: "message", id: "a", message: { role: "assistant", content: [{ type: "text", text: "y".repeat(500) }] } })}\n`,
			);

			assert.equal(observeSessionGrowth(running, 2000), true);
			assert.equal(running.lastProgressAt, undefined, "no entry was added, so the child produced nothing new");

			appendMessage(sessionFile, "assistant");
			assert.equal(observeSessionGrowth(running, 3000), true);
			assert.equal(running.lastProgressAt, 3000);
		});

		void it("skips full reads of unchanged transcripts but still checks for a missing file", () => {
			const sessionFile = createSessionFile(makeDir(), [{ type: "session", id: "sess", version: 3 }]);
			const running = makeRunning(sessionFile);
			let reads = 0;

			const countReads = (...args: Parameters<typeof readEntriesAfter>) => {
				reads++;

				return readEntriesAfter(...args);
			};

			assert.equal(observeSessionGrowth(running, 0, countReads), true);
			assert.equal(observeSessionGrowth(running, 500, countReads), true);
			assert.equal(reads, 1);
			appendMessage(sessionFile, "assistant");
			assert.equal(observeSessionGrowth(running, 900, countReads), true);
			assert.equal(observeSessionGrowth(running, 1200, countReads), true);
			assert.equal(reads, 2);
			assert.equal(running.lastProgressAt, 900);
			rmSync(sessionFile);
			assert.equal(observeSessionGrowth(running, 1500, countReads), false);
		});

		void it("detects an equal-size replacement with the same modification time", () => {
			const sessionFile = join(makeDir(), "child.jsonl");
			const replacement = sessionFile + ".next";
			const header = JSON.stringify({ type: "session", id: "sess", version: 3 });
			const next = header + '\n{"type":"message","message":{"role":"assistant"}}\n';
			writeFileSync(sessionFile, header.padEnd(next.length - 1) + "\n");
			writeFileSync(replacement, next);
			utimesSync(sessionFile, 1000, 1000);
			utimesSync(replacement, 1000, 1000);
			const running = makeRunning(sessionFile);
			assert.equal(observeSessionGrowth(running, 0), true);
			renameSync(replacement, sessionFile);
			assert.equal(observeSessionGrowth(running, 900), true);
			assert.equal(running.lastProgressAt, 900);
		});

		void it("credits a child record appended during an observation to the next observation", () => {
			const sessionFile = createSessionFile(makeDir(), [{ type: "session", id: "sess", version: 3 }]);
			const running = { ...makeRunning(sessionFile), timeoutBudget: { idleTimeoutSeconds: 1 } };
			let appendAfterNextAccess = false;

			const readThenAppend = (...args: Parameters<typeof readEntriesAfter>) => {
				const read = readEntriesAfter(...args);

				if (appendAfterNextAccess) {
					appendAfterNextAccess = false;
					appendMessage(sessionFile, "assistant");
				}

				return read;
			};

			assert.equal(observeSessionGrowth(running, 0, readThenAppend), true);

			appendMessage(sessionFile, "user");
			appendAfterNextAccess = true;
			assert.equal(observeSessionGrowth(running, 900, readThenAppend), true);
			assert.equal(running.lastProgressAt, undefined, "the record landed after this observation read the file");

			assert.equal(observeSessionGrowth(running, 1800, readThenAppend), true);
			assert.equal(running.lastProgressAt, 1800, "the next observation examines the record it missed");
			assert.equal(checkSubagentTimeout(running, 1800), null);
		});

		void it("records child output after a widget read failure once the observer holds a baseline", () => {
			const sessionFile = join(makeDir(), "child.jsonl");
			writeFileSync(sessionFile, "");
			const running = { ...makeRunning(sessionFile), timeoutBudget: { idleTimeoutSeconds: 1 } };
			const widget = new SubagentWidgetManager(() => [running]);

			try {
				assert.equal(observeSessionGrowth(running, 500), true);
				assert.equal(running.lastProgressAt, undefined);

				rmSync(sessionFile);
				mkdirSync(sessionFile);
				widget.refreshRunningSubagentStateForTest(running);
				rmSync(sessionFile, { recursive: true });
				writeFileSync(sessionFile, `${JSON.stringify({ type: "session", id: "sess", version: 3 })}\n`);
				appendMessage(sessionFile, "assistant");

				assert.equal(observeSessionGrowth(running, 1000), true);
				assert.equal(running.lastProgressAt, 1000);
				assert.equal(checkSubagentTimeout(running, 1000), null);
			} finally {
				widget.reset();
			}
		});

		void it("measures the idle budget from launch until the child first produces output", () => {
			const sessionFile = createSessionFile(makeDir(), [{ type: "session", id: "sess", version: 3 }]);
			const running = { ...makeRunning(sessionFile), startTime: 1000, timeoutBudget: { idleTimeoutSeconds: 10 } };

			assert.equal(observeSessionGrowth(running, 2000), true);
			assert.equal(checkSubagentTimeout(running, 10_999), null);
			assert.deepEqual(checkSubagentTimeout(running, 11_000), { kind: "idle-timeout", seconds: 10 });

			appendMessage(sessionFile, "toolResult");
			assert.equal(observeSessionGrowth(running, 9000), true);
			assert.equal(checkSubagentTimeout(running, 18_999), null);
			assert.deepEqual(checkSubagentTimeout(running, 19_000), { kind: "idle-timeout", seconds: 10 });
		});

		void it("still sees child output when the status widget refreshed the transcript first", () => {
			const sessionFile = createSessionFile(makeDir(), [{ type: "session", id: "sess", version: 3 }]);
			const running = { ...makeRunning(sessionFile), timeoutBudget: { idleTimeoutSeconds: 1 } };
			const widget = new SubagentWidgetManager(() => [running]);

			try {
				assert.equal(observeSessionGrowth(running, 0), true);

				appendMessage(sessionFile, "assistant");
				widget.refreshRunningSubagentStateForTest(running);
				assert.equal(observeSessionGrowth(running, 900), true);
				assert.equal(running.lastProgressAt, 900);
				assert.equal(checkSubagentTimeout(running, 1000), null);

				appendMessage(sessionFile, "toolResult");
				widget.refreshRunningSubagentStateForTest(running);
				assert.equal(observeSessionGrowth(running, 1800), true);
				assert.equal(running.lastProgressAt, 1800);
				assert.equal(checkSubagentTimeout(running, 2000), null);
			} finally {
				widget.reset();
			}
		});

		void it("does not let a widget refresh turn runtime traffic or silence into child progress", () => {
			const sessionFile = createSessionFile(makeDir(), [{ type: "session", id: "sess", version: 3 }]);
			const running = { ...makeRunning(sessionFile), timeoutBudget: { idleTimeoutSeconds: 1 } };
			const widget = new SubagentWidgetManager(() => [running]);

			try {
				assert.equal(observeSessionGrowth(running, 0), true);

				appendMessage(sessionFile, "user");
				widget.refreshRunningSubagentStateForTest(running);
				assert.equal(observeSessionGrowth(running, 500), true);

				widget.refreshRunningSubagentStateForTest(running);
				assert.equal(observeSessionGrowth(running, 1000), true);
				assert.equal(running.lastProgressAt, undefined);
				assert.deepEqual(checkSubagentTimeout(running, 1000), { kind: "idle-timeout", seconds: 1 });
			} finally {
				widget.reset();
			}
		});

		void it("dates child output by the transcript entry's own time, not by when the parent looked", () => {
			const sessionFile = createSessionFile(makeDir(), [{ type: "session", id: "sess", version: 3 }]);
			const running = { ...makeRunning(sessionFile), startTime: 1000, timeoutBudget: { idleTimeoutSeconds: 10 } };
			assert.equal(observeSessionGrowth(running, 2000), true);

			appendFileSync(
				sessionFile,
				`${JSON.stringify({ type: "message", id: "a", timestamp: new Date(4000).toISOString(), message: { role: "assistant", content: [] } })}\n`,
			);

			assert.equal(observeSessionGrowth(running, 9000), true);
			assert.equal(running.lastProgressAt, 4000);
			assert.deepEqual(checkSubagentTimeout(running, 14_000), { kind: "idle-timeout", seconds: 10 });
		});

		void it("reports an unparsable transcript as unreadable without throwing or advancing the clocks", () => {
			const sessionFile = createSessionFile(makeDir(), [{ type: "session", id: "sess", version: 3 }]);
			const running = makeRunning(sessionFile);
			assert.equal(observeSessionGrowth(running, 1000), true);

			appendFileSync(sessionFile, "{not json\n");

			assert.equal(observeSessionGrowth(running, 2000), false);
			assert.equal(observeSessionGrowth(running, 2500), false, "an unreadable version is never cached as readable");
			assert.equal(running.lastProgressAt, undefined);

			writeFileSync(sessionFile, `${JSON.stringify({ type: "session", id: "sess", version: 3 })}\n`);
			appendMessage(sessionFile, "assistant");
			assert.equal(observeSessionGrowth(running, 3000), true);
			assert.equal(running.lastProgressAt, 3000);
		});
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
