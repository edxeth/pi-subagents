import { refuseWrapUpRestart } from "../../../../test/support/wrap-up-restart.ts";
import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import type { PollResult } from "../../../mux/poll.ts";
import { watchSubagentWithRuntime } from "../interactive-watch.ts";
import type { RunningSubagent } from "../../../types.ts";
import {
	afterEach,
	assert,
	beforeEach,
	createSessionFile,
	createTestDir,
	describe,
	it,
	rmSync,
} from "../../../../test/support/index.ts";

void describe("interactive watcher sentinel cleanup", () => {
	let dir = "";

	beforeEach(() => {
		dir = createTestDir();
	});

	afterEach(() => {
		rmSync(dir, { recursive: true, force: true });
	});

	void it("removes a spawn acknowledgement written after the launch stopped waiting, and nothing else", async () => {
		const sessionFile = createSessionFile(dir, [
			{ type: "session", id: "sess", version: 3 },
			{ type: "message", id: "a1", message: { role: "assistant", content: [{ type: "text", text: "Done." }] } },
		]);

		const sessionText = readFileSync(sessionFile, "utf8");
		const doneSentinelFile = join(dir, "done.txt");
		const unrelated = join(dir, "notes.txt");

		writeFileSync(unrelated, "keep\n");

		const running: RunningSubagent = {
			id: "pane-child",
			name: "pane-child",
			task: "Change files",
			mode: "interactive",
			executionState: "running",
			deliveryState: "detached",
			parentClosePolicy: "terminate",
			async: true,
			startTime: Date.now(),
			sessionFile,
			surface: "pane-child-surface",
			doneSentinelFile,
		};

		const waitForExit = async () => {
			writeFileSync(`${doneSentinelFile}.spawned`, "4242\n");
			writeFileSync(`${doneSentinelFile}.pid`, "4242\n");
			writeFileSync(doneSentinelFile, "0\n");

			const pollResult: PollResult = { reason: "sentinel", exitCode: 0 };

			return pollResult;
		};

		const result = await watchSubagentWithRuntime(
			running,
			{
				restartForTimeoutWrapUp: refuseWrapUpRestart,
				cleanupNoSessionSessionFile() {},
				async closeRunningSurface() {},
				waitForExit,
			},
			new AbortController().signal,
		);

		assert.equal(result.exitCode, 0);
		assert.deepEqual(
			readdirSync(dir).toSorted(),
			[basename(sessionFile), basename(unrelated)].toSorted(),
			"the marker, the sentinel, and its pid file are gone; other files stay",
		);
		assert.equal(readFileSync(unrelated, "utf8"), "keep\n");
		assert.equal(readFileSync(sessionFile, "utf8"), sessionText, "the session is untouched");
	});
});
