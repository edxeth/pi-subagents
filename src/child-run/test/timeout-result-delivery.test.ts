import { routeSubagentOutcome } from "../result-router.ts";
import type { RunningSubagent, SubagentResult } from "../../types.ts";
import { recordingParent } from "../../../test/support/parent-messages.ts";
import { afterEach, assert, describe, it } from "../../../test/support/index.ts";
import { resetSubagentState, setRunningSubagent } from "../../../test/support/running-subagents.ts";

function makeRunning(overrides: Partial<RunningSubagent> = {}) {
	const runningSubagent: RunningSubagent = {
		id: "child-timeout-delivery",
		name: "runaway",
		task: "Loop forever",
		mode: "background",
		executionState: "running",
		deliveryState: "detached",
		parentClosePolicy: "terminate",
		async: true,
		startTime: Date.now(),
		sessionFile: "/tmp/runaway-child.jsonl",
		...overrides,
	};

	return runningSubagent;
}

function makeResult(overrides: Partial<SubagentResult> = {}) {
	const subagentResult: SubagentResult = {
		name: "runaway",
		task: "Loop forever",
		summary: "Background agent exited with code 143",
		summarySource: "runtime",
		sessionFile: "/tmp/runaway-child.jsonl",
		exitCode: 143,
		elapsed: 900,
		...overrides,
	};

	return subagentResult;
}

function deliver(running: RunningSubagent, result: SubagentResult) {
	const { pi, sent } = recordingParent();
	setRunningSubagent(running);
	routeSubagentOutcome({
		pi,
		running,
		result,
	});

	return sent[0]?.content ?? "";
}

void describe("timeout result delivery", () => {
	afterEach(() => resetSubagentState());

	void it("explains the kill instead of reporting a bare non-zero exit", () => {
		const content = deliver(makeRunning(), makeResult({ timedOut: "timeout", timedOutAfter: 900 }));

		assert.match(content, /ran out of time, so the system stopped it after 15m/);
		assert.match(content, /It wrote no text before it stopped/);
		assert.doesNotMatch(content, /produced no/);
		assert.doesNotMatch(content, /failed after .+ \(exit 143\)/);
		assert.doesNotMatch(content, /Background agent exited with code 143/);
	});

	void it("hands the parent the partial work of a child without a sign of life, and does not call every such child frozen", () => {
		const content = deliver(
			makeRunning(),
			makeResult({
				summary: "Mapped the auth flow; the session layer is untouched.",
				summarySource: "subagent",
				timedOut: "idle-timeout",
				timedOutAfter: 180,
			}),
		);

		assert.match(content, /limit of 3m without activity/);
		assert.match(content, /Mapped the auth flow; the session layer is untouched\./);
		assert.match(content, /its process was frozen, its model gave no answer, or/);
		assert.match(content, /You can resume the sub-agent or start a new one/);
		assert.doesNotMatch(content, /better to finish the work yourself/);
	});

	void it("names the session but never hands out an unbounded raw resume command", () => {
		const content = deliver(makeRunning(), makeResult({ timedOut: "timeout", timedOutAfter: 900 }));

		assert.match(content, /Session: \/tmp\/runaway-child\.jsonl/);
		assert.match(content, /Resume: subagent_resume with this sessionFile; the same time limit applies again\.$/);
		assert.doesNotMatch(content, /pi --session/);
	});

	void it("withholds the session reference and the resume command when the agent blocks resume", () => {
		const content = deliver(
			makeRunning({ timeoutBlocksResume: true }),
			makeResult({ timedOut: "timeout", timedOutAfter: 900, timeoutBlocksResume: true }),
		);

		assert.match(content, /does not allow a resume after a limit ends it/);
		assert.doesNotMatch(content, /Session:|Resume:/);
	});

	void it("leaves an ordinary completion untouched", () => {
		const content = deliver(
			makeRunning(),
			makeResult({ summary: "All done.", summarySource: "subagent", exitCode: 0, elapsed: 12 }),
		);

		assert.match(content, /completed \(12s\)/);
		assert.doesNotMatch(content, /the system stopped it/);
	});

	void it("hands out a run that ended in its report phase as completed, and withholds the resume its agent blocks", () => {
		const ended = {
			summary: "Reported the committed findings; the final integration check remains unfinished.",
			summarySource: "subagent",
			exitCode: 0,
			elapsed: 81,
			endedInReportPhase: { seconds: 100 },
		} as const;

		const open = deliver(makeRunning(), makeResult(ended));

		const blocked = deliver(
			makeRunning({ timeoutBlocksResume: true }),
			makeResult({ ...ended, timeoutBlocksResume: true }),
		);

		for (const content of [open, blocked]) {
			assert.match(content, /completed \(1m 21s\), but its time limit ended it/);
			assert.match(content, /Reported the committed findings/);
			assert.doesNotMatch(content, /ran out of time/);
		}

		assert.match(open, /Resume: subagent_resume/);
		assert.match(blocked, /does not allow a resume after a limit ends it/);
		assert.doesNotMatch(blocked, /Session:|Resume:/);
	});
});
