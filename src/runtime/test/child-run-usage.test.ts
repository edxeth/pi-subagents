import { ChildProcess } from "node:child_process";
import { existsSync, writeFileSync } from "node:fs";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import type { PollResult } from "../../mux/poll.ts";
import { watchBackgroundSubagentWithRuntime } from "../background-watch.ts";
import { watchSubagentWithRuntime } from "../interactive-watch.ts";
import { routeSubagentOutcome } from "../result-router.ts";
import { terminateBackgroundChildProcess } from "../shutdown.ts";
import { writeSubagentExitSidecar } from "../../session/exit-sidecar.ts";
import { runUsagePath } from "../../session/run-usage.ts";
import type { RunningSubagent, SubagentResult } from "../../types.ts";
import {
	afterEach,
	assert,
	createSessionFile,
	createTestDir,
	describe,
	it,
	rmSync,
} from "../../../test/support/index.ts";
import { resetSubagentStateForTest } from "../../../test/support/project.ts";

type UsageRecord = Parameters<ExtensionAPI["appendUsage"]>[0];

const dirs: string[] = [];

function usage(input: number, total: number) {
	return {
		input,
		output: 0,
		cacheRead: 0,
		cacheWrite: 0,
		totalTokens: input,
		cost: { input: total, output: 0, cacheRead: 0, cacheWrite: 0, total },
	};
}

function record(model: string, input: number, total: number) {
	return { provider: "anthropic", model, usage: usage(input, total) };
}

function childSession() {
	const dir = createTestDir();
	dirs.push(dir);

	return createSessionFile(dir, [{ type: "session", id: "child", version: 3 }]);
}

function childReports(sessionFile: string, runId: string, records: object[]) {
	writeFileSync(runUsagePath(sessionFile), JSON.stringify({ runId, records }));
}

function recordingParent() {
	const sent: string[] = [];
	const recorded: UsageRecord[] = [];

	const pi = {
		sendMessage: (message: { content: unknown }) => {
			sent.push(String(message.content));
		},
		appendUsage: (entry: UsageRecord) => {
			recorded.push(entry);
		},
	};

	return { pi, sent, recorded };
}

function makeRunning(sessionFile: string, overrides: Partial<RunningSubagent> = {}) {
	const running: RunningSubagent = {
		id: "usage-child",
		name: "explorer-1",
		agent: "explorer",
		task: "Explore",
		mode: "background",
		executionState: "running",
		deliveryState: "detached",
		parentClosePolicy: "terminate",
		async: true,
		startTime: Date.now(),
		sessionFile,
		...overrides,
	};

	return running;
}

function route(pi: ReturnType<typeof recordingParent>["pi"], running: RunningSubagent, result: SubagentResult) {
	routeSubagentOutcome({ pi, running, result, formatElapsed: (seconds) => `${seconds}s`, updateWidget: () => {} });
}

async function watchExitedBackgroundChild(running: RunningSubagent) {
	const child = new ChildProcess();
	running.childProcess = child;

	const watching = watchBackgroundSubagentWithRuntime(
		running,
		{
			cleanupNoSessionSessionFile: (current) => {
				if (current.noSession) rmSync(current.sessionFile, { force: true });
			},
			terminateBackgroundChildProcess,
		},
		new AbortController().signal,
	);

	child.emit("error", Object.assign(new Error("spawn pi ENOENT"), { code: "ENOENT", syscall: "spawn pi" }));

	return watching;
}

function inputs(recorded: UsageRecord[]) {
	return recorded.map(({ model, usage: { input } }) => [model, input]);
}

void describe("a child run's model usage in its parent's totals", () => {
	afterEach(() => {
		resetSubagentStateForTest();

		for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
	});

	void it("records a background run's report as subagent usage per model, named after the child, and takes the report", async () => {
		const sessionFile = childSession();
		childReports(sessionFile, "run-background", [record("m1", 11, 0.625), record("m2", 5, 0.25)]);
		const running = makeRunning(sessionFile, { noSession: true });
		const parent = recordingParent();

		const result = await watchExitedBackgroundChild(running);
		assert.equal(existsSync(runUsagePath(sessionFile)), false, "the report is taken before the result is routed");
		route(parent.pi, running, result);

		assert.equal(parent.sent.length, 1, "the result itself is still delivered");
		assert.deepEqual(parent.recorded, [
			{ kind: "subagent", ...record("m1", 11, 0.625), note: "explorer-1" },
			{ kind: "subagent", ...record("m2", 5, 0.25), note: "explorer-1" },
		]);
	});

	void it("records an interactive run when its pane exits", async () => {
		const sessionFile = childSession();
		childReports(sessionFile, "run-interactive", [record("m1", 7, 0.5)]);
		const running = makeRunning(sessionFile, { mode: "interactive", surface: "pane" });
		const parent = recordingParent();

		const result = await watchSubagentWithRuntime(
			running,
			{
				cleanupNoSessionSessionFile() {},
				async closeRunningSurface() {},
				waitForExit: async () => ({ reason: "sentinel", exitCode: 0 }) satisfies PollResult,
			},
			new AbortController().signal,
		);

		route(parent.pi, running, result);

		assert.deepEqual(inputs(parent.recorded), [["m1", 7]]);
	});

	void it("records a run once: routed twice, or its report read again under the same run id", async () => {
		const sessionFile = childSession();
		const parent = recordingParent();
		childReports(sessionFile, "run-once", [record("m1", 10, 0.5)]);
		const first = makeRunning(sessionFile);

		const firstResult = await watchExitedBackgroundChild(first);
		route(parent.pi, first, firstResult);
		route(parent.pi, first, firstResult);

		childReports(sessionFile, "run-once", [record("m1", 10, 0.5)]);
		const again = makeRunning(sessionFile);
		route(parent.pi, again, await watchExitedBackgroundChild(again));

		childReports(sessionFile, "run-resumed", [record("m1", 3, 0.25)]);
		const resumed = makeRunning(sessionFile);
		route(parent.pi, resumed, await watchExitedBackgroundChild(resumed));

		assert.deepEqual(inputs(parent.recorded), [
			["m1", 10],
			["m1", 3],
		]);
	});

	void it("sums a timed-out run and its wrap-up continuation into one record per model", async () => {
		const sessionFile = childSession();
		const firstChild = new ChildProcess();
		const wrapUpChild = new ChildProcess();
		const parent = recordingParent();
		let firstReportTaken: boolean | undefined;

		const running = makeRunning(sessionFile, {
			childProcess: firstChild,
			timeoutBudget: { timeoutSeconds: 2 },
			timeoutWarnThreshold: 50,
		});

		const result = await watchBackgroundSubagentWithRuntime(
			running,
			{
				cleanupNoSessionSessionFile() {},
				terminateBackgroundChildProcess(_current, signal) {
					if (signal !== "SIGTERM") return;
					childReports(sessionFile, "run-interrupted", [record("m1", 10, 0.5), record("m2", 4, 0.25)]);
					writeSubagentExitSidecar(sessionFile, { type: "done" });
					firstChild.emit("exit", 0);
				},
				async restartForTimeoutWrapUp(current) {
					firstReportTaken = !existsSync(runUsagePath(sessionFile));
					current.childProcess = wrapUpChild;
					childReports(sessionFile, "run-wrap-up", [record("m1", 3, 0.25)]);
					writeSubagentExitSidecar(sessionFile, { type: "done" });
					setTimeout(() => wrapUpChild.emit("exit", 0), 50);
				},
			},
			new AbortController().signal,
		);

		route(parent.pi, running, result);

		assert.equal(firstReportTaken, true, "the parent takes the first report before the wrap-up process starts");
		assert.deepEqual(inputs(parent.recorded), [
			["m1", 13],
			["m2", 4],
		]);
	});

	void it("records nothing for a malformed report and still delivers the result", async () => {
		const sessionFile = childSession();
		writeFileSync(runUsagePath(sessionFile), '{"runId":');
		const running = makeRunning(sessionFile);
		const parent = recordingParent();

		route(parent.pi, running, await watchExitedBackgroundChild(running));

		assert.equal(parent.sent.length, 1);
		assert.deepEqual(parent.recorded, []);
	});
});
