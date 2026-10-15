import fs, { appendFileSync, mkdirSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { mock } from "node:test";
import { observeProgressSidecar, observeSessionGrowth } from "../../src/runtime/child-progress-observer.ts";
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
			assert.equal(running.entries, undefined);
			assert.equal(running.bytes, undefined);
		});

		void it("takes a baseline first, then counts only child-produced growth as progress", () => {
			const sessionFile = createSessionFile(makeDir(), [{ type: "session", id: "sess", version: 3 }]);
			const running = makeRunning(sessionFile);

			assert.equal(observeSessionGrowth(running, 1000), true);
			assert.equal(running.entries, 1);
			assert.equal(running.lastProgressAt, undefined, "the launch header is not progress");

			appendMessage(sessionFile, "user");
			assert.equal(observeSessionGrowth(running, 2000), true);
			assert.equal(running.entries, 2);
			assert.equal(running.lastProgressAt, undefined, "a prompt the runtime wrote is not child progress");

			appendMessage(sessionFile, "assistant");
			assert.equal(observeSessionGrowth(running, 3000), true);
			assert.equal(running.entries, 3);
			assert.equal(running.lastProgressAt, 3000);
		});

		void it("does not count a transcript that grew in bytes without gaining entries as child progress", () => {
			const sessionFile = createSessionFile(makeDir(), [{ type: "session", id: "sess", version: 3 }]);
			const running = makeRunning(sessionFile);
			appendMessage(sessionFile, "user");
			appendMessage(sessionFile, "assistant");
			assert.equal(observeSessionGrowth(running, 1000), true);
			assert.equal(running.entries, 3);

			// The file is rewritten with fewer but larger records: more bytes, no new entry.
			writeFileSync(
				sessionFile,
				`${JSON.stringify({ type: "session", id: "sess", version: 3, padding: "x".repeat(500) })}\n` +
					`${JSON.stringify({ type: "message", id: "a", message: { role: "assistant", content: [{ type: "text", text: "y".repeat(500) }] } })}\n`,
			);

			assert.equal(observeSessionGrowth(running, 2000), true);
			assert.equal(running.entries, 2);
			assert.equal(running.lastProgressAt, undefined, "no entry was added, so the child produced nothing new");
		});

		void it("credits a child message that lands after the entry count to the next observation, not the current one", () => {
			const sessionFile = createSessionFile(makeDir(), [{ type: "session", id: "sess", version: 3 }]);
			const running = { ...makeRunning(sessionFile), timeoutBudget: { idleTimeoutSeconds: 1 } };
			let afterNextStat: (() => void) | undefined;
			let afterNextRead: (() => void) | undefined;
			const realStatSync = fs.statSync;
			const realReadFileSync = fs.readFileSync;

			// The child writes concurrently with the parent's reads. Each read is real; the
			// hooks only decide where an append lands between them.
			const statSync = mock.method(fs, "statSync", (path: fs.PathLike) => {
				const stat = realStatSync(path);
				const hook = afterNextStat;
				afterNextStat = undefined;
				hook?.();

				return stat;
			});

			const readFileSync = mock.method(
				fs,
				"readFileSync",
				(path: fs.PathOrFileDescriptor, encoding: BufferEncoding) => {
					const content = realReadFileSync(path, encoding);
					const hook = afterNextRead;
					afterNextRead = undefined;
					hook?.();

					return content;
				},
			);

			syncBuiltinESMExports();

			try {
				// Poll 1: a message lands after the size read but before the entry count, so
				// the recorded size lags the recorded entry count by that message.
				afterNextStat = () => appendMessage(sessionFile, "assistant");
				assert.equal(observeSessionGrowth(running, 1000), true);
				assert.equal(running.entries, 2);

				// Poll 2: the size now shows that message but the count shows nothing new, and
				// a further message lands right after the count. Entries are credited only when
				// the count grew, so neither message is progress yet and the idle budget is spent.
				afterNextRead = () => appendMessage(sessionFile, "assistant");
				assert.equal(observeSessionGrowth(running, 2000), true);
				assert.equal(running.entries, 2);
				assert.equal(running.lastProgressAt, undefined);
				assert.deepEqual(checkSubagentTimeout(running, 2000), { kind: "idle-timeout", seconds: 1 });

				// Poll 3: the count grew, so the child's output is progress and the budget is renewed.
				assert.equal(observeSessionGrowth(running, 3000), true);
				assert.equal(running.entries, 3);
				assert.equal(running.lastProgressAt, 3000);
				assert.equal(checkSubagentTimeout(running, 3000), null);
			} finally {
				statSync.mock.restore();
				readFileSync.mock.restore();
				syncBuiltinESMExports();
			}
		});

		void it("records child output on its first observation after a widget read failure", () => {
			const sessionFile = join(makeDir(), "child.jsonl");
			writeFileSync(sessionFile, "");
			const running = { ...makeRunning(sessionFile), timeoutBudget: { idleTimeoutSeconds: 1 } };
			const widget = new SubagentWidgetManager(() => [running]);
			const realReadFileSync = fs.readFileSync;
			let failRead = true;
			let appendAfterRead = false;

			const readFileSync = mock.method(
				fs,
				"readFileSync",
				(path: fs.PathOrFileDescriptor, encoding: BufferEncoding) => {
					if (path === sessionFile && failRead) {
						failRead = false;
						throw Object.assign(new Error(`Cannot read session ${sessionFile}`), { code: "EIO" });
					}

					const content = realReadFileSync(path, encoding);

					if (path === sessionFile && appendAfterRead) {
						appendAfterRead = false;
						appendMessage(sessionFile, "assistant");
					}

					return content;
				},
			);

			syncBuiltinESMExports();

			try {
				// The widget records the size before its transcript read fails. The
				// watcher therefore has a byte baseline but no entry-count baseline.
				widget.refreshRunningSubagentStateForTest(running);
				assert.equal(running.bytes, 0);
				assert.equal(running.entries, undefined);
				writeFileSync(sessionFile, `${JSON.stringify({ type: "session", id: "sess", version: 3 })}\n`);

				// A child message arrives after the header-only count, before the
				// observer reads the new entries from the real file.
				appendAfterRead = true;
				assert.equal(observeSessionGrowth(running, 1000), true);
				assert.equal(running.entries, 1);
				assert.equal(running.lastProgressAt, 1000);
				assert.equal(checkSubagentTimeout(running, 1000), null);
			} finally {
				readFileSync.mock.restore();
				syncBuiltinESMExports();
				widget.reset();
			}
		});

		void it("reports an unparsable transcript as unreadable without throwing or advancing the clocks", () => {
			const sessionFile = createSessionFile(makeDir(), [{ type: "session", id: "sess", version: 3 }]);
			const running = makeRunning(sessionFile);
			assert.equal(observeSessionGrowth(running, 1000), true);

			appendFileSync(sessionFile, "{not json\n");

			assert.equal(observeSessionGrowth(running, 2000), false);
			assert.equal(running.entries, 1, "a failed read keeps the last good entry count");
			assert.equal(running.lastProgressAt, undefined);
		});
	});

	void describe("progress sidecar", () => {
		void it("treats a changed nested-tool stamp as progress after the baseline observation", () => {
			const sessionFile = join(makeDir(), "child.jsonl");
			const running = makeRunning(sessionFile);

			observeProgressSidecar(running, 1000);
			assert.equal(running.nestedToolProgress, "", "no sidecar yet is an empty baseline");

			writeSubagentProgressSidecar(sessionFile, "call:1");
			observeProgressSidecar(running, 2000);
			assert.equal(running.nestedToolProgress, "call:1");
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
			assert.equal(running.nestedToolProgress, "", "the unreadable stamp changes nothing");
			assert.equal(running.lastProgressAt, undefined);
		});
	});
});
