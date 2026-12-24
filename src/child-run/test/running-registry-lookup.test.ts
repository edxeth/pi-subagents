import type { RunningSubagent, SubagentResult } from "../../types.ts";
import { cacheCompletedSubagentResult } from "../state.ts";
import { findRunningSubagent, findTrackedSubagent } from "../running-registry.ts";
import { afterEach, assert, describe, it } from "../../../test/support/index.ts";
import { resetSubagentState, setRunningSubagent } from "../../../test/support/running-subagents.ts";

function makeRunning(id: string, name: string, overrides: Partial<RunningSubagent> = {}) {
	const runningSubagent: RunningSubagent = {
		id,
		name,
		task: "Look things up",
		mode: "background",
		executionState: "running",
		deliveryState: "detached",
		parentClosePolicy: "terminate",
		startTime: Date.now(),
		sessionFile: `/tmp/${id}.jsonl`,
		...overrides,
	};

	return runningSubagent;
}

function cacheFinished(running: RunningSubagent, result: Partial<SubagentResult> = {}) {
	return cacheCompletedSubagentResult(running, {
		name: running.name,
		task: running.task,
		summary: "done",
		summarySource: "subagent",
		sessionFile: running.sessionFile,
		exitCode: 0,
		elapsed: 1,
		...result,
	});
}

void describe("subagent lookup resolution", () => {
	afterEach(() => {
		resetSubagentState();
	});

	void it("finds a running child by id before any name pass", () => {
		setRunningSubagent(makeRunning("id-1", "other"));

		assert.equal(findRunningSubagent("id-1").running?.name, "other");
		assert.equal(findTrackedSubagent("id-1").running?.id, "id-1");
	});

	void it("resolves a unique exact name for running and completed children", () => {
		const finished = makeRunning("done-1", "sweeper");
		cacheFinished(finished);
		setRunningSubagent(makeRunning("run-1", "watcher"));

		assert.equal(findRunningSubagent("watcher").running?.id, "run-1");
		assert.equal(findRunningSubagent("sweeper").error, 'No running subagent matches "sweeper".');

		const tracked = findTrackedSubagent("sweeper");

		assert.equal(tracked.cached?.id, "done-1");
		assert.equal(findTrackedSubagent("watcher").running?.id, "run-1");
	});

	void it("prefers a completed match over a same-named running child", () => {
		cacheFinished(makeRunning("done-2", "dual"));
		setRunningSubagent(makeRunning("run-2", "dual"));

		const tracked = findTrackedSubagent("dual");

		assert.equal(tracked.cached?.id, "done-2");
		assert.equal(tracked.running, undefined);
	});

	void it("refuses ambiguous exact names in both registries", () => {
		setRunningSubagent(makeRunning("a", "twin"));
		setRunningSubagent(makeRunning("b", "twin"));

		assert.match(findRunningSubagent("twin").error ?? "", /Multiple subagents named "twin"/);

		cacheFinished(makeRunning("c", "twin"));
		cacheFinished(makeRunning("d", "twin"));

		assert.match(findTrackedSubagent("twin").error ?? "", /Multiple completed subagents match "twin"/);
	});

	void it("falls back to case-insensitive names and refuses ambiguity", () => {
		setRunningSubagent(makeRunning("ci-1", "Sweeper"));

		assert.equal(findRunningSubagent("sweeper").running?.id, "ci-1");

		const tracked = findTrackedSubagent("sweeper");

		assert.equal(tracked.running?.id, "ci-1");

		setRunningSubagent(makeRunning("ci-2", "SWEEPER"));

		assert.match(findRunningSubagent("sweeper").error ?? "", /Multiple subagents named "sweeper"/);
		assert.match(findTrackedSubagent("sweeper").error ?? "", /Multiple running subagents match "sweeper"/);
	});

	void it("refuses ambiguous case-insensitive completed names", () => {
		cacheFinished(makeRunning("cc-1", "Finder"));
		cacheFinished(makeRunning("cc-2", "finder"));

		assert.match(findTrackedSubagent("FINDER").error ?? "", /Multiple completed subagents match "FINDER"/);
	});

	void it("reports no match when nothing is registered", () => {
		assert.match(findRunningSubagent("ghost").error ?? "", /No running subagent matches "ghost"/);
		assert.match(findTrackedSubagent("ghost").error ?? "", /No subagent matches "ghost"/);
	});
});
