import { getCoordinatorOnlyTurnPrompt } from "../coordinator-turn-stop.ts";
import { buildCompletedSubagentResult, getWatcherSignal } from "../state.ts";
import type { RunningSubagent, SubagentResult } from "../../types.ts";
import { assert, describe, it } from "../../../test/support/index.ts";

function makeRunning(overrides: Partial<RunningSubagent> = {}) {
	const runningSubagent: RunningSubagent = {
		id: "test-id",
		name: "test-agent",
		task: "test task",
		mode: "background",
		executionState: "running",
		deliveryState: "detached",
		parentClosePolicy: "terminate",
		blocking: false,
		async: true,
		autoExit: true,
		sessionFile: "/tmp/test.jsonl",
		startTime: Date.now(),
		...overrides,
	};

	return runningSubagent;
}

function makeResult(overrides: Partial<SubagentResult> = {}) {
	const subagentResult: SubagentResult = {
		name: "test-agent",
		task: "test task",
		summary: "done",
		summarySource: "subagent",
		exitCode: 0,
		elapsed: 5,
		...overrides,
	};

	return subagentResult;
}

void describe("getWatcherSignal", () => {
	void it("is scoped to the child watcher controller", () => {
		const watcherAbort = new AbortController();

		const signal = getWatcherSignal(makeRunning(), watcherAbort);

		assert.equal(signal, watcherAbort.signal);
		assert.equal(signal.aborted, false);
		watcherAbort.abort();
		assert.equal(signal.aborted, true);
	});
});

void describe("getSubagentCompletionStatus (via buildCompletedSubagentResult)", () => {
	void it("returns completed when exitCode is 0 and no errorMessage", () => {
		const result = buildCompletedSubagentResult(makeRunning(), makeResult());
		assert.equal(result.status, "completed");
		assert.equal(result.exitCode, 0);
	});

	void it("treats an operator-closed manual interactive child as completed when it produced output", () => {
		const result = buildCompletedSubagentResult(
			makeRunning({ mode: "interactive", autoExit: false }),
			makeResult({ exitCode: 1, summary: "TMP_INTERACTIVE_MANUAL_READY" }),
		);

		assert.equal(result.status, "completed");
	});

	void it("keeps a manual interactive child failed when it produced no output", () => {
		const result = buildCompletedSubagentResult(
			makeRunning({ mode: "interactive", autoExit: false }),
			makeResult({
				exitCode: 1,
				summary: "Sub-agent exited with code 1",
				summarySource: "runtime",
			}),
		);

		assert.equal(result.status, "failed");
	});

	void it("keeps a manual interactive child failed on an explicit provider error", () => {
		const result = buildCompletedSubagentResult(
			makeRunning({ mode: "interactive", autoExit: false }),
			makeResult({
				exitCode: 1,
				summary: "partial work",
				errorMessage: "529 Overloaded",
			}),
		);

		assert.equal(result.status, "failed");
	});

	void it("does not apply the manual-close carve-out to auto-exit or background children", () => {
		const interactiveAutoExit = buildCompletedSubagentResult(
			makeRunning({ mode: "interactive", autoExit: true }),
			makeResult({ exitCode: 1, summary: "TMP_INTERACTIVE_AUTO_OK" }),
		);

		assert.equal(interactiveAutoExit.status, "failed");

		const backgroundManual = buildCompletedSubagentResult(
			makeRunning({ mode: "background", autoExit: false }),
			makeResult({ exitCode: 1, summary: "TMP_BACKGROUND_MANUAL_OK" }),
		);

		assert.equal(backgroundManual.status, "failed");
	});

	void it("keeps a manual interactive child failed when the watcher hit an error path", () => {
		const result = buildCompletedSubagentResult(
			makeRunning({ mode: "interactive", autoExit: false }),
			makeResult({
				exitCode: 1,
				summary: "Subagent error: Failed to read subagent surface while polling for exit",
				error: "Failed to read subagent surface while polling for exit",
			}),
		);

		assert.equal(result.status, "failed");
	});

	void it("returns failed when exitCode is non-zero", () => {
		const result = buildCompletedSubagentResult(makeRunning(), makeResult({ exitCode: 1 }));
		assert.equal(result.status, "failed");
	});

	void it("returns failed for a clean exit whose processes were not confirmed stopped", () => {
		const result = buildCompletedSubagentResult(makeRunning(), makeResult({ exitCode: 0, timeoutKillFailed: true }));
		assert.equal(result.status, "failed");
	});

	void it("keeps an unconfirmed cancellation cancelled", () => {
		const result = buildCompletedSubagentResult(
			makeRunning(),
			makeResult({ error: "cancelled", exitCode: 1, timeoutKillFailed: true }),
		);

		assert.equal(result.status, "cancelled");
		assert.equal(result.timeoutKillFailed, true);
	});

	void it("returns cancelled when error is 'cancelled'", () => {
		const result = buildCompletedSubagentResult(makeRunning(), makeResult({ error: "cancelled", exitCode: 1 }));
		assert.equal(result.status, "cancelled");
	});

	void it("returns failed when errorMessage is set even if exitCode is 0", () => {
		const result = buildCompletedSubagentResult(
			makeRunning(),
			makeResult({
				exitCode: 0,
				errorMessage: "Anthropic 529 Overloaded after 3 retries",
			}),
		);

		assert.equal(result.status, "failed");
	});

	void it("returns failed when the child stopped before producing a result", () => {
		const result = buildCompletedSubagentResult(
			makeRunning(),
			makeResult({
				exitCode: 0,
				summary: "Subagent stopped before producing a result (stopReason: length)",
			}),
		);

		assert.equal(result.status, "failed");
	});

	void it("prefers cancelled over errorMessage", () => {
		const result = buildCompletedSubagentResult(
			makeRunning(),
			makeResult({
				error: "cancelled",
				exitCode: 0,
				errorMessage: "would be ignored",
			}),
		);

		assert.equal(result.status, "cancelled");
	});

	void it("threads errorMessage through to CompletedSubagentResult", () => {
		const result = buildCompletedSubagentResult(
			makeRunning(),
			makeResult({
				exitCode: 0,
				errorMessage: "Provider timeout",
			}),
		);

		assert.equal(result.errorMessage, "Provider timeout");
	});

	void it("coordinator-only turn prompt follows the disable flag", () => {
		const saved = process.env.PI_SUBAGENT_DISABLE_COORDINATOR_ONLY_TURN;

		try {
			delete process.env.PI_SUBAGENT_DISABLE_COORDINATOR_ONLY_TURN;
			assert.match(getCoordinatorOnlyTurnPrompt(), /runtime may stop after this tool batch/);

			process.env.PI_SUBAGENT_DISABLE_COORDINATOR_ONLY_TURN = "1";
			assert.match(getCoordinatorOnlyTurnPrompt(), /may continue with non-overlapping work/);
		} finally {
			if (saved === undefined) delete process.env.PI_SUBAGENT_DISABLE_COORDINATOR_ONLY_TURN;
			else process.env.PI_SUBAGENT_DISABLE_COORDINATOR_ONLY_TURN = saved;
		}
	});
});
