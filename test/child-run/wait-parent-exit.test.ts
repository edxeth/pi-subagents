import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import subagentsExtension from "../../src/subagents.ts";
import type { WaitRuntime } from "../../src/child-run/wait.ts";
import { waitForSubagentResult } from "../../src/child-run/wait-result.ts";
import type { RunningSubagent } from "../../src/types.ts";
import { createTestDir } from "../support/index.ts";
import { extensionContext } from "../support/extension-context.ts";
import { ExtensionRecorder } from "../support/extension-recorder.ts";
import { resetSubagentState, setRunningSubagent } from "../support/running-subagents.ts";
import { waitForSubagent } from "../../src/wiring.ts";

function waitingChild(parentExit: AbortSignal) {
	const child: RunningSubagent = {
		id: "child",
		name: "resumed-child",
		task: "Keep working",
		mode: "background",
		executionState: "running",
		deliveryState: "detached",
		parentClosePolicy: "continue",
		startTime: Date.now(),
		sessionFile: "/tmp/no-such-child-session.jsonl",
		completionPromise: new Promise(() => {}),
	};

	const stops: string[] = [];

	const runtime: WaitRuntime = {
		runningSubagents: new Map([[child.id, child]]),
		completedSubagentResults: new Map(),
		findTrackedSubagent: () => ({ id: child.id, running: child }),
		cacheCompletedSubagentResult: () => assert.fail("nothing completes"),
		updateWidget() {},
		deliverCompletedSubagentResultViaSteer: () => assert.fail("a wait does not steer"),
		stopRunningSubagent: async (running) => {
			stops.push(running.id);
		},
		closeSurface() {},
		parentExitSignal: parentExit,
	};

	return { child, runtime, stops };
}

void test("a parent exit ends a wait without stopping the child, also when the call is aborted right after", async () => {
	const call = new AbortController();
	const parent = new AbortController();
	const { runtime, stops } = waitingChild(parent.signal);
	const waiting = waitForSubagentResult({ id: "child" }, runtime, call.signal);

	parent.abort();
	call.abort();
	const result = await waiting;

	assert.deepEqual(stops, [], "the parent-close policy, not the wait, decides about the child");
	assert.match(JSON.stringify(result.content), /this session is ending/);
});

void test("a wait that starts after the parent exit began returns at once and leaves the child to its policy", async () => {
	const parent = new AbortController();
	parent.abort();
	const { child, runtime, stops } = waitingChild(parent.signal);

	const result = await waitForSubagentResult({ id: "child" }, runtime, new AbortController().signal);

	assert.deepEqual(stops, [], "the child is not stopped by the wait");
	assert.match(JSON.stringify(result.content), /this session is ending/);
	assert.equal(child.resultOwner, undefined, "the wait releases its ownership of the child's result");
	assert.equal(child.deliveryState, "detached");
});

void test("an aborted call without a parent exit still stops the child it waited for", async () => {
	const call = new AbortController();
	const { runtime, stops } = waitingChild(new AbortController().signal);
	const waiting = waitForSubagentResult({ id: "child" }, runtime, call.signal);

	call.abort();
	await waiting;
	assert.deepEqual(stops, ["child"]);
});

void test("a replacement session that reuses the extension still waits for its running child", async (t) => {
	const dir = createTestDir();
	const previousConfig = process.env.PI_CODING_AGENT_DIR;
	process.env.PI_CODING_AGENT_DIR = dir;
	mkdirSync(join(dir, "agents"));
	writeFileSync(join(dir, "agents", "worker.md"), "---\nname: worker\ndescription: Worker\n---\nWork.");

	t.after(() => {
		resetSubagentState();

		if (previousConfig === undefined) delete process.env.PI_CODING_AGENT_DIR;
		else process.env.PI_CODING_AGENT_DIR = previousConfig;
	});

	const ctx = extensionContext({ cwd: dir });
	const old = new ExtensionRecorder();
	subagentsExtension(old.api);
	await old.emitAndCollect({ type: "session_shutdown", reason: "new" }, ctx);
	const replacement = new ExtensionRecorder();
	subagentsExtension(replacement.api);
	t.after(() => replacement.emitAndCollect({ type: "session_shutdown", reason: "quit" }, ctx));

	setRunningSubagent({
		id: "child",
		name: "child",
		task: "work",
		mode: "background",
		executionState: "running",
		deliveryState: "detached",
		parentClosePolicy: "continue",
		startTime: Date.now(),
		sessionFile: join(dir, "child.jsonl"),
		completionPromise: new Promise(() => {}),
	});

	const outcome = await Promise.race([
		waitForSubagent({ id: "child" }).then(() => "ended"),
		new Promise((resolve) => {
			setTimeout(() => resolve("still waiting"), 50);
		}),
	]);

	assert.equal(outcome, "still waiting", "the old session's exit does not end the new session's waits");
});
