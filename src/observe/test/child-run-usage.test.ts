import { refuseWrapUpRestart } from "../../../test/support/wrap-up-restart.ts";
import { ChildProcess } from "node:child_process";
import { readdirSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import type { PollResult } from "../../mux/poll.ts";
import { watchBackgroundSubagentWithRuntime } from "../../child-run/watch/background-watch.ts";
import { openRunUsageGeneration } from "../child-run-usage.ts";
import { watchSubagentWithRuntime } from "../../child-run/watch/interactive-watch.ts";
import { routeSubagentOutcome } from "../../child-run/result-router.ts";
import { signalChildGroup as terminateBackgroundChildProcess } from "../../process/process-group-stop.ts";
import { writeSubagentExitSidecar } from "../../session/exit-sidecar.ts";
import { newRunUsageFile } from "../../session/run-usage.ts";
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
import { resetSubagentState } from "../../../test/support/running-subagents.ts";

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

function childReports(reportFile: string, records: object[]) {
	writeFileSync(reportFile, JSON.stringify({ records }));
}

function reportFilesLeft(sessionFile: string) {
	return readdirSync(dirname(sessionFile)).filter((name) => name.includes(".run-usage"));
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
	const runUsageFiles = [newRunUsageFile(sessionFile)];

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
		runUsageFiles,
		...overrides,
	};

	return running;
}

function launched(running: RunningSubagent) {
	const [file] = running.runUsageFiles ?? [];
	assert.ok(file, "the launch named a report file");

	return file;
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
			restartForTimeoutWrapUp: refuseWrapUpRestart,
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
		resetSubagentState();

		for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
	});

	void it("records a background run's report as subagent usage per model, named after the child, and takes the report", async () => {
		const sessionFile = childSession();
		const running = makeRunning(sessionFile, { noSession: true });
		childReports(launched(running), [record("m1", 11, 0.625), record("m2", 5, 0.25)]);
		const parent = recordingParent();

		const result = await watchExitedBackgroundChild(running);
		assert.deepEqual(reportFilesLeft(sessionFile), [], "the report is taken before the result is routed");
		route(parent.pi, running, result);

		assert.equal(parent.sent.length, 1, "the result itself is still delivered");
		assert.deepEqual(parent.recorded, [
			{ kind: "subagent", ...record("m1", 11, 0.625), note: "explorer-1" },
			{ kind: "subagent", ...record("m2", 5, 0.25), note: "explorer-1" },
		]);
	});

	void it("records an interactive run when its pane exits", async () => {
		const sessionFile = childSession();
		const running = makeRunning(sessionFile, { mode: "interactive", surface: "pane" });
		childReports(launched(running), [record("m1", 7, 0.5)]);
		const parent = recordingParent();

		const result = await watchSubagentWithRuntime(
			running,
			{
				restartForTimeoutWrapUp: refuseWrapUpRestart,
				cleanupNoSessionSessionFile() {},
				async closeRunningSurface() {},
				waitForExit: async () => ({ reason: "sentinel", exitCode: 0 }) satisfies PollResult,
			},
			new AbortController().signal,
		);

		route(parent.pi, running, result);

		assert.deepEqual(inputs(parent.recorded), [["m1", 7]]);
	});

	void it("records a run once when routed twice, and a resumed run only from its own report", async () => {
		const sessionFile = childSession();
		const parent = recordingParent();
		const first = makeRunning(sessionFile);
		childReports(launched(first), [record("m1", 10, 0.5)]);

		const firstResult = await watchExitedBackgroundChild(first);
		route(parent.pi, first, firstResult);
		route(parent.pi, first, firstResult);

		const resumed = makeRunning(sessionFile);
		childReports(launched(resumed), [record("m1", 3, 0.25)]);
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
					childReports(launched(running), [record("m1", 10, 0.5), record("m2", 4, 0.25)]);
					writeSubagentExitSidecar(sessionFile, { type: "done" });
					firstChild.emit("exit", 0);
				},
				async restartForTimeoutWrapUp(current) {
					const wrapUpReport = openRunUsageGeneration(current);
					current.childProcess = wrapUpChild;
					childReports(wrapUpReport, [record("m1", 3, 0.25)]);
					writeSubagentExitSidecar(sessionFile, { type: "done" });
					setTimeout(() => wrapUpChild.emit("exit", 0), 50);
				},
			},
			new AbortController().signal,
		);

		route(parent.pi, running, result);

		assert.deepEqual(inputs(parent.recorded), [
			["m1", 13],
			["m2", 4],
		]);
		assert.deepEqual(reportFilesLeft(sessionFile), []);
	});

	void it("counts both interactive generations when the old pane writes after its wrap-up", async () => {
		const sessionFile = childSession();
		const parent = recordingParent();

		const running = makeRunning(sessionFile, {
			mode: "interactive",
			surface: "pane",
			timeoutWrapUp: { kind: "timeout", seconds: 120, threshold: 80 },
		});

		const original = launched(running);
		childReports(original, [record("m1", 10, 10)]);

		const result = await watchSubagentWithRuntime(
			running,
			{
				cleanupNoSessionSessionFile() {},
				async closeRunningSurface() {
					throw new Error("close failed, original still alive");
				},
				async restartForTimeoutWrapUp(current) {
					const wrapUpReport = openRunUsageGeneration(current);
					childReports(wrapUpReport, [record("m1", 3, 3)]);
					childReports(original, [record("m1", 11, 11)]);
				},
				waitForExit: async () => ({ reason: "sentinel", exitCode: 0 }) satisfies PollResult,
			},
			new AbortController().signal,
		);

		route(parent.pi, running, result);

		assert.deepEqual(inputs(parent.recorded), [["m1", 14]]);
		assert.deepEqual(reportFilesLeft(sessionFile), []);
	});

	void it("records nothing for a run that failed to start, whatever reports earlier processes left", async () => {
		const sessionFile = childSession();
		const usageOfEarlier = [record("m1", 12, 0.13)];
		writeFileSync(`${sessionFile}.run-usage`, JSON.stringify({ runId: "previous-child", records: usageOfEarlier }));
		childReports(newRunUsageFile(sessionFile), usageOfEarlier);
		const running = makeRunning(sessionFile);
		const parent = recordingParent();

		const result = await watchExitedBackgroundChild(running);
		route(parent.pi, running, result);

		assert.equal(result.exitCode !== 0, true, "the failed start is still reported");
		assert.deepEqual(parent.recorded, []);
	});

	void it("records nothing for a malformed report and still delivers the result", async () => {
		const sessionFile = childSession();
		const running = makeRunning(sessionFile);
		writeFileSync(launched(running), '{"records":');
		const parent = recordingParent();

		route(parent.pi, running, await watchExitedBackgroundChild(running));

		assert.equal(parent.sent.length, 1);
		assert.deepEqual(parent.recorded, []);
	});
});
