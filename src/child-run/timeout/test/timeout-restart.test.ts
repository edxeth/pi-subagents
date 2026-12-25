import { describe, it } from "node:test";
import type { RunningSubagent } from "../../../types.ts";
import { startTimeoutWrapUpWithinDeadline } from "../timeout-restart.ts";
import { assert } from "../../../../test/support/index.ts";

void describe("timeout wrap-up restart", () => {
	void it("hands an aborted signal to a restart that begins after the hard deadline, also when the limit is already recorded as expired", async () => {
		const running: RunningSubagent = {
			id: "late",
			name: "late",
			task: "Report what is done",
			mode: "background",
			executionState: "running",
			deliveryState: "detached",
			parentClosePolicy: "terminate",
			async: true,
			startTime: Date.now() - 60_000,
			sessionFile: "/nonexistent/late.jsonl",
			timeoutBudget: { timeoutSeconds: 30 },
			timeoutExpiry: { kind: "timeout", seconds: 30 },
		};

		const abortedAtStart: boolean[] = [];

		await assert.rejects(
			startTimeoutWrapUpWithinDeadline(running, new AbortController().signal, {
				restart: async (_current, signal) => {
					abortedAtStart.push(signal.aborted);
					signal.throwIfAborted();
				},
				stopStarted: async () => {},
				handedOff: new AbortController().signal,
			}),
			/hard deadline was reached during wrap-up restart/,
		);
		assert.deepEqual(abortedAtStart, [true]);
	});
});
