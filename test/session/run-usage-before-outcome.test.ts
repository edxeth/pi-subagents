import { refuseWrapUpRestart } from "../support/wrap-up-restart.ts";
import { existsSync } from "node:fs";
import type { TestContext } from "node:test";
import type { AssistantMessage } from "@earendil-works/pi-ai";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { collectChildRunUsage, recordChildRunUsage } from "../../src/child-run/child-run-usage.ts";
import { watchSubagentWithRuntime } from "../../src/child-run/watch/interactive-watch.ts";
import { newRunUsageFile } from "../../src/session/run-usage.ts";
import type { RunningSubagent } from "../../src/types.ts";
import {
	childSessionFile,
	drive,
	exitedPid,
	loadChild,
	mockForcedExitTimer,
	sidecar,
} from "../support/child-question.ts";
import { toolContext } from "../support/extension-context.ts";
import { sessionShutdownEvent } from "../support/extension-events.ts";
import { afterEach, assert, describe, it } from "../support/index.ts";
import { resetRuntimeSlots } from "../support/runtime-slots.ts";

type UsageRecord = Parameters<ExtensionAPI["appendUsage"]>[0];

function toolCallReply(input: number, total: number) {
	return {
		role: "assistant",
		provider: "anthropic",
		api: "anthropic-messages",
		model: "m1",
		content: [{ type: "toolCall", id: "call", name: "subagent_message", arguments: {} }],
		usage: {
			input,
			output: 1,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: input + 1,
			cost: { input: total, output: 0, cacheRead: 0, cacheWrite: 0, total },
		},
		stopReason: "toolUse",
		timestamp: Date.now(),
	} satisfies AssistantMessage;
}

function inputs(running: RunningSubagent) {
	const recorded: UsageRecord[] = [];
	recordChildRunUsage({ appendUsage: (record) => recorded.push(record) }, running);

	return recorded.map(({ model, usage }) => [model, usage.input]);
}

function runningChild(sessionFile: string, reportFile: string) {
	const running: RunningSubagent = {
		id: "asker",
		name: "scout",
		task: "t",
		mode: "interactive",
		executionState: "running",
		deliveryState: "detached",
		parentClosePolicy: "terminate",
		surface: "pane-1",
		startTime: Date.now(),
		sessionFile,
		noSession: true,
		runUsageFiles: [reportFile],
	};

	return running;
}

function childInToolCall(t: TestContext, env: Record<string, string>) {
	const sessionFile = childSessionFile();
	const reportFile = newRunUsageFile(sessionFile);

	const child = loadChild(t, {
		sessionFile,
		env: { PI_SUBAGENT_PARENT_PID: exitedPid(), PI_SUBAGENT_RUN_USAGE_FILE: reportFile, ...env },
	});

	child.start();
	child.sessionManager.appendMessage(toolCallReply(12, 0.13));

	return { child, reportFile };
}

void describe("a child's usage report before it publishes its outcome", () => {
	afterEach(() => {
		resetRuntimeSlots("runUsageReport");
	});

	void it("counts the turn that asked, when the parent's pane watch ends on the question of an auto-exit pane", async (t) => {
		mockForcedExitTimer(t);
		const { child, reportFile } = childInToolCall(t, { PI_SUBAGENT_SURFACE: "pane-1", PI_SUBAGENT_AUTO_EXIT: "1" });

		const running = runningChild(child.sessionFile, reportFile);

		const watched = watchSubagentWithRuntime(
			running,
			{
				restartForTimeoutWrapUp: refuseWrapUpRestart,
				cleanupNoSessionSessionFile() {},
				async closeRunningSurface() {},
			},
			new AbortController().signal,
		);

		await drive(t, child.ask({}));
		const result = await drive(t, watched);

		assert.ok(result.ping, "the watch ended on the question");
		assert.deepEqual(inputs(running), [["m1", 12]]);
		assert.equal(existsSync(reportFile), false, "the parent took the report");
	});

	void it("counts the turn that asked, when a held pane without auto-exit ends on its question at the operator's close", async (t) => {
		mockForcedExitTimer(t);
		const { child, reportFile } = childInToolCall(t, { PI_SUBAGENT_SURFACE: "pane-1" });

		const running = runningChild(child.sessionFile, reportFile);

		const watched = watchSubagentWithRuntime(
			running,
			{
				restartForTimeoutWrapUp: refuseWrapUpRestart,
				cleanupNoSessionSessionFile() {},
				async closeRunningSurface() {},
			},
			new AbortController().signal,
		);

		await drive(t, child.ask({}));
		assert.equal(sidecar(child.sessionFile), undefined, "the held pane records no outcome while it stays open");

		child.recorder.emit(sessionShutdownEvent(), child.ctx);
		const result = await drive(t, watched);

		assert.ok(result.ping, "the watch ended on the question");
		assert.deepEqual(inputs(running), [["m1", 12]]);
		assert.equal(existsSync(reportFile), false, "the parent took the report");
	});

	void it("has written the turn that called subagent_done when its outcome appears", async (t) => {
		const { child, reportFile } = childInToolCall(t, {});
		const done = child.recorder.tools.get("subagent_done");
		assert.ok(done, "the child has subagent_done");

		await done.execute("call", {}, undefined, undefined, toolContext({ shutdown: () => {} }));

		assert.equal(sidecar(child.sessionFile)?.type, "done");
		const running = runningChild(child.sessionFile, reportFile);
		collectChildRunUsage(running);
		assert.deepEqual(inputs(running), [["m1", 12]]);
	});
});
