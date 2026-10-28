import fs, { appendFileSync, mkdirSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { mock } from "node:test";
import {
	observeAnswerWait,
	observeProgressSidecar,
	observeSessionGrowth,
} from "../../src/runtime/child-progress-observer.ts";
import { writeAnswerWaitSidecar } from "../../src/session/answer-wait-sidecar.ts";
import { writeSubagentProgressSidecar } from "../../src/session/progress-sidecar.ts";
import { checkSubagentTimeout } from "../../src/runtime/timeout-budget.ts";
import { SubagentWidgetManager } from "../../src/runtime/widget.ts";
import type { RunningSubagent } from "../../src/types.ts";
import { afterEach, assert, createSessionFile, createTestDir, describe, it, join, rmSync } from "../support/index.ts";

const dirs: string[] = [];

function makeDir(): string {
	const dir = createTestDir();
	dirs.push(dir);

	return dir;
}

function makeRunning(sessionFile: string): RunningSubagent {
	return {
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
}

function appendMessage(sessionFile: string, role: string): void {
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

			// The file is rewritten with fewer but larger records: more bytes, no new entry.
			writeFileSync(
				sessionFile,
				`${JSON.stringify({ type: "session", id: "sess", version: 3, padding: "x".repeat(500) })}\n` +
					`${JSON.stringify({ type: "message", id: "a", message: { role: "assistant", content: [{ type: "text", text: "y".repeat(500) }] } })}\n`,
			);

			assert.equal(observeSessionGrowth(running, 2000), true);
			assert.equal(running.lastProgressAt, undefined, "no entry was added, so the child produced nothing new");

			// The rewrite became the new baseline, so the next child record counts.
			appendMessage(sessionFile, "assistant");
			assert.equal(observeSessionGrowth(running, 3000), true);
			assert.equal(running.lastProgressAt, 3000);
		});

		// The child appends while the parent reads. Each read is real; the hook only
		// decides that an append lands right after the observer's first file access.
		void it("credits a child record appended during an observation to the next observation", () => {
			const sessionFile = createSessionFile(makeDir(), [{ type: "session", id: "sess", version: 3 }]);
			const running = { ...makeRunning(sessionFile), timeoutBudget: { idleTimeoutSeconds: 1 } };
			let appendAfterNextAccess = false;
			const realStatSync = fs.statSync;
			const realReadFileSync = fs.readFileSync;

			const appendIfArmed = (path: fs.PathLike | fs.PathOrFileDescriptor) => {
				if (path !== sessionFile || !appendAfterNextAccess) return;
				appendAfterNextAccess = false;
				appendMessage(sessionFile, "assistant");
			};

			const statSync = mock.method(fs, "statSync", (path: fs.PathLike) => {
				const stat = realStatSync(path);
				appendIfArmed(path);

				return stat;
			});

			const readFileSync = mock.method(
				fs,
				"readFileSync",
				(path: fs.PathOrFileDescriptor, encoding: BufferEncoding) => {
					const content = realReadFileSync(path, encoding);
					appendIfArmed(path);

					return content;
				},
			);

			syncBuiltinESMExports();

			try {
				assert.equal(observeSessionGrowth(running, 0), true);

				appendAfterNextAccess = true;
				assert.equal(observeSessionGrowth(running, 900), true);
				assert.equal(running.lastProgressAt, undefined, "the record landed after this observation read the file");

				assert.equal(observeSessionGrowth(running, 1800), true);
				assert.equal(running.lastProgressAt, 1800, "the next observation examines the record it missed");
				assert.equal(checkSubagentTimeout(running, 1800), null);
			} finally {
				statSync.mock.restore();
				readFileSync.mock.restore();
				syncBuiltinESMExports();
			}
		});

		void it("records child output after a widget read failure once the observer holds a baseline", () => {
			const sessionFile = join(makeDir(), "child.jsonl");
			writeFileSync(sessionFile, "");
			const running = { ...makeRunning(sessionFile), timeoutBudget: { idleTimeoutSeconds: 1 } };
			const widget = new SubagentWidgetManager(() => [running]);
			const realReadFileSync = fs.readFileSync;
			let failRead = false;

			const readFileSync = mock.method(
				fs,
				"readFileSync",
				(path: fs.PathOrFileDescriptor, encoding: BufferEncoding) => {
					if (path === sessionFile && failRead) {
						failRead = false;
						throw Object.assign(new Error(`Cannot read session ${sessionFile}`), { code: "EIO" });
					}

					return realReadFileSync(path, encoding);
				},
			);

			syncBuiltinESMExports();

			try {
				// The observer's own first look at the empty file is its baseline.
				assert.equal(observeSessionGrowth(running, 500), true);
				assert.equal(running.lastProgressAt, undefined);

				// The widget's transcript read fails; that must not disturb the idle clock.
				failRead = true;
				widget.refreshRunningSubagentStateForTest(running);
				writeFileSync(sessionFile, `${JSON.stringify({ type: "session", id: "sess", version: 3 })}\n`);
				appendMessage(sessionFile, "assistant");

				assert.equal(observeSessionGrowth(running, 1000), true);
				assert.equal(running.lastProgressAt, 1000);
				assert.equal(checkSubagentTimeout(running, 1000), null);
			} finally {
				readFileSync.mock.restore();
				syncBuiltinESMExports();
				widget.reset();
			}
		});

		void it("measures the idle budget from launch until the child first produces output", () => {
			const sessionFile = createSessionFile(makeDir(), [{ type: "session", id: "sess", version: 3 }]);
			const running = { ...makeRunning(sessionFile), startTime: 1000, timeoutBudget: { idleTimeoutSeconds: 10 } };

			// The launch header is the baseline, not a free interval.
			assert.equal(observeSessionGrowth(running, 2000), true);
			assert.equal(checkSubagentTimeout(running, 10_999), null);
			assert.deepEqual(checkSubagentTimeout(running, 11_000), { kind: "idle-timeout", seconds: 10 });

			// Child output renews the full budget from the observation that saw it.
			appendMessage(sessionFile, "toolResult");
			assert.equal(observeSessionGrowth(running, 9000), true);
			assert.equal(checkSubagentTimeout(running, 18_999), null);
			assert.deepEqual(checkSubagentTimeout(running, 19_000), { kind: "idle-timeout", seconds: 10 });
		});

		// Regression for issue #30: the status widget re-reads every child's
		// transcript every 80 ms while the parent has a UI, so it almost always
		// runs between a child write and the next idle-clock poll.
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

		void it("reports an unparsable transcript as unreadable without throwing or advancing the clocks", () => {
			const sessionFile = createSessionFile(makeDir(), [{ type: "session", id: "sess", version: 3 }]);
			const running = makeRunning(sessionFile);
			assert.equal(observeSessionGrowth(running, 1000), true);

			appendFileSync(sessionFile, "{not json\n");

			assert.equal(observeSessionGrowth(running, 2000), false);
			assert.equal(running.lastProgressAt, undefined);

			// The failed read kept the last good baseline, so once the bad record is
			// replaced by a complete child record, that record counts as progress.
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

		void it("ignores a sidecar that cannot be read instead of failing supervision", () => {
			const sessionFile = join(makeDir(), "child.jsonl");
			const running = makeRunning(sessionFile);

			observeProgressSidecar(running, 1000);
			// A directory in the sidecar's place fails with EISDIR, not the benign ENOENT.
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

			// Unlike the stamp, the record is a state, not a counter: the first sight already credits.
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
