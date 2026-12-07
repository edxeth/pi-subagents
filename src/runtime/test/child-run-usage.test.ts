import { ChildProcess } from "node:child_process";
import { appendFileSync, existsSync } from "node:fs";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import type { PollResult } from "../../mux/poll.ts";
import { watchBackgroundSubagentWithRuntime } from "../background-watch.ts";
import { watchSubagentWithRuntime } from "../interactive-watch.ts";
import { routeSubagentOutcome } from "../result-router.ts";
import { terminateBackgroundChildProcess } from "../shutdown.ts";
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

function assistant(model: string, input: number, total: number) {
	return {
		type: "message",
		message: { role: "assistant", provider: "anthropic", model, content: [], usage: usage(input, total) },
	};
}

function childSession(entries: object[]) {
	const dir = createTestDir();
	dirs.push(dir);

	return createSessionFile(dir, [{ type: "session", id: "child", version: 3 }, ...entries]);
}

function recordingParent() {
	const sent: string[] = [];
	const recorded: UsageRecord[] = [];

	const pi = {
		sendMessage: (message: { content: unknown }) => {
			sent.push(String(message.content));
		},
		appendUsage: (record: UsageRecord) => {
			recorded.push(record);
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

void describe("a child run's model usage in its parent's totals", () => {
	afterEach(() => {
		resetSubagentStateForTest();

		for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
	});

	void it("records a background run as subagent usage per model, named after the child, also for a deleted no-session file", async () => {
		const sessionFile = childSession([assistant("m1", 10, 0.5), assistant("m2", 5, 0.25), assistant("m1", 1, 0.125)]);
		const running = makeRunning(sessionFile, { noSession: true });
		const parent = recordingParent();

		const result = await watchExitedBackgroundChild(running);
		assert.equal(existsSync(sessionFile), false, "the no-session file is gone before the result is routed");
		route(parent.pi, running, result);

		assert.equal(parent.sent.length, 1, "the result itself is still delivered");
		const piCombinedM1 = { ...usage(11, 0.625), cost: { ...usage(11, 0.625).cost, totalFromProvider: false } };

		assert.deepEqual(parent.recorded, [
			{ kind: "subagent", provider: "anthropic", model: "m1", usage: piCombinedM1, note: "explorer-1" },
			{ kind: "subagent", provider: "anthropic", model: "m2", usage: usage(5, 0.25), note: "explorer-1" },
		]);
	});

	void it("records an interactive run when its pane exits", async () => {
		const sessionFile = childSession([assistant("m1", 7, 0.5)]);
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

		assert.deepEqual(
			parent.recorded.map(({ model, usage: { input } }) => [model, input]),
			[["m1", 7]],
		);
	});

	void it("records a run routed twice only once, and a resumed run with only the entries it added", async () => {
		const sessionFile = childSession([assistant("m1", 10, 0.5)]);
		const parent = recordingParent();
		const first = makeRunning(sessionFile, { launchEntryCount: 1 });

		const firstResult = await watchExitedBackgroundChild(first);
		route(parent.pi, first, firstResult);
		route(parent.pi, first, firstResult);

		const sameRun = makeRunning(sessionFile, { launchEntryCount: 1 });
		route(parent.pi, sameRun, await watchExitedBackgroundChild(sameRun));

		appendFileSync(sessionFile, `\n${JSON.stringify(assistant("m1", 3, 0.25))}\n`);
		const resumed = makeRunning(sessionFile, { launchEntryCount: 2 });
		route(parent.pi, resumed, await watchExitedBackgroundChild(resumed));

		assert.deepEqual(
			parent.recorded.map(({ usage: { input } }) => input),
			[10, 3],
		);
	});
});
