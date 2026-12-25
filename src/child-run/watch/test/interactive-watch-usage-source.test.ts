import { watchSubagentWithRuntime } from "../interactive-watch.ts";
import type { PollResult } from "../../../mux/poll.ts";
import { writeSubagentExitSidecar } from "../../../session/exit-sidecar.ts";
import type { RunningSubagent } from "../../../types.ts";
import { assert, createSessionFile, createTestDir, describe, it } from "../../../../test/support/index.ts";
import { refuseWrapUpRestart } from "../../../../test/support/wrap-up-restart.ts";

function watchPane(seen: PollResult, prepare: (sessionFile: string) => void = () => {}) {
	const sessionFile = createSessionFile(createTestDir(), [{ type: "session", id: "sess", version: 3 }]);

	const running: RunningSubagent = {
		id: "pane-child",
		name: "pane-child",
		task: "Report",
		mode: "interactive",
		executionState: "running",
		deliveryState: "detached",
		parentClosePolicy: "terminate",
		startTime: Date.now(),
		sessionFile,
		surface: "pane-child-surface",
	};

	return watchSubagentWithRuntime(
		running,
		{
			cleanupNoSessionSessionFile() {},
			restartForTimeoutWrapUp: refuseWrapUpRestart,
			async closeRunningSurface() {},
			async waitForExit() {
				prepare(sessionFile);

				return seen;
			},
		},
		new AbortController().signal,
	);
}

void describe("interactive watch final usage source", () => {
	void it("keeps the completion reason of a record that carries no context counts", async () => {
		const result = await watchPane({
			reason: "done",
			exitCode: 0,
			outputTokens: 12,
			completionReason: "context-pressure",
		});

		assert.equal(result.contextWarned, true);
	});

	void it("takes the counts of the exit record when the pane showed only its done marker", async () => {
		const result = await watchPane({ reason: "sentinel", exitCode: 0 }, (sessionFile) =>
			writeSubagentExitSidecar(sessionFile, { type: "done", contextTokens: 5, contextWindow: 10 }),
		);

		assert.equal(result.contextTokens, 5);
	});

	void it("uses the counts of the record the wait already took", async () => {
		const result = await watchPane({ reason: "done", exitCode: 0, contextTokens: 7, contextWindow: 10 });

		assert.equal(result.contextTokens, 7);
	});
});
