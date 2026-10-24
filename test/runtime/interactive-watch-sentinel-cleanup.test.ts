import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import type { PollResult } from "../../src/mux/poll.ts";
import { watchSubagentWithRuntime } from "../../src/runtime/interactive-watch.ts";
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
 * The files the interactive watcher removes when a pane child's generation
 * ends. A worktree launch that stopped waiting for the pane's spawn
 * acknowledgement leaves the launcher's `.spawned` marker unconsumed; the
 * marker can appear after the launch returned, so the watcher removes it with
 * the done sentinel and its pid file (`cleanupDoneSentinel`).
 */
void describe("interactive watcher sentinel cleanup", () => {
	let dir = "";
	let savedMux: string | undefined;

	beforeEach(() => {
		dir = createTestDir();
		savedMux = process.env.PI_SUBAGENT_MUX;
		// Pin the backend away from zellij so the injected poll is used.
		process.env.PI_SUBAGENT_MUX = "tmux";
	});

	afterEach(() => {
		if (savedMux == null) delete process.env.PI_SUBAGENT_MUX;
		else process.env.PI_SUBAGENT_MUX = savedMux;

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

		// The pane launcher acknowledges late, then the child finishes and writes its sentinel.
		const pollForExit = async (): Promise<PollResult> => {
			writeFileSync(`${doneSentinelFile}.spawned`, "4242\n");
			writeFileSync(`${doneSentinelFile}.pid`, "4242\n");
			writeFileSync(doneSentinelFile, "0\n");

			return { reason: "sentinel", exitCode: 0 };
		};

		const result = await watchSubagentWithRuntime(
			running,
			{ cleanupNoSessionSessionFile() {}, async closeRunningSurface() {}, pollForExit },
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
