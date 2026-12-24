import { describe, it } from "node:test";
import { pickFinalUsageSource } from "../interactive-watch.ts";
import type { PollResult } from "../../../mux/poll.ts";
import { assert } from "../../../../test/support/index.ts";

void describe("interactive watch final usage source", () => {
	void it("keeps the poll result when it carries no context counts", () => {
		const pollResult: PollResult = {
			reason: "done",
			exitCode: 0,
			outputTokens: 12,
			completionReason: "context-pressure",
		};

		assert.equal(pickFinalUsageSource(pollResult, undefined)?.completionReason, "context-pressure");
	});

	void it("prefers the sidecar when it has counts the poll result lacks", () => {
		const pollResult: PollResult = { reason: "done", exitCode: 0 };
		const exitSignal: PollResult = { reason: "done", exitCode: 0, contextTokens: 5, contextWindow: 10 };

		assert.equal(pickFinalUsageSource(pollResult, exitSignal)?.contextTokens, 5);
	});

	void it("uses the poll result once it has its own counts", () => {
		const pollResult: PollResult = { reason: "done", exitCode: 0, contextTokens: 7, contextWindow: 10 };
		const exitSignal: PollResult = { reason: "done", exitCode: 0, contextTokens: 5, contextWindow: 10 };

		assert.equal(pickFinalUsageSource(pollResult, exitSignal)?.contextTokens, 7);
	});
});
