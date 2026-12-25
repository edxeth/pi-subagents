import { originalArgv } from "../support/pi-started-with-prompt.ts";
import { join } from "node:path";
import { afterEach, describe, it } from "node:test";
import { writeSubagentLaunchMetadataEntry } from "../../src/session/session-files.ts";
import { registerSubagentResumeTool, type ResumeToolRuntime } from "../../src/resume/resume-tool.ts";
import type { RunningSubagent } from "../../src/types.ts";
import { detailsOf } from "../support/report-details.ts";
import { assert, createTestDir, writeExecutable, writeFileSync } from "../support/index.ts";
import { toolContext } from "../support/extension-context.ts";
import { ExtensionRecorder, type RecordedTool } from "../support/extension-recorder.ts";
import { isolateAmbientSpawnGrant } from "../support/ambient-spawn-grant.ts";
import { holdTestInterrupt } from "../support/pending-interrupt.ts";
import { getSubagentBatchStopMetadata } from "../../src/child-run/coordinator-turn-stop.ts";
import { resetSubagentState } from "../support/running-subagents.ts";

process.argv = originalArgv;

isolateAmbientSpawnGrant();

function writeAsyncChildSession(dir: string) {
	const sessionFile = join(dir, "async-child.jsonl");
	writeFileSync(
		sessionFile,
		`${JSON.stringify({
			type: "session",
			version: 3,
			id: "s",
			timestamp: new Date().toISOString(),
			cwd: dir,
		})}\n`,
	);
	writeSubagentLaunchMetadataEntry(sessionFile, {
		version: 1,
		timestamp: new Date().toISOString(),
		name: "async-child",
		mode: "background",
		sessionMode: "lineage-only",
		autoExit: true,
		parentClosePolicy: "terminate",
		async: true,
		denyTools: [],
		noContextFiles: false,
		noSession: false,
		agentConfigDir: dir,
		cwd: dir,
		boundarySystemPrompt: false,
	});

	return sessionFile;
}

interface AwaitTrackingRuntime {
	tool: RecordedTool;
	awaited: RunningSubagent[];
	signals: (AbortSignal | undefined)[];
}

function registerResumeTool() {
	const awaited: RunningSubagent[] = [];
	const signals: (AbortSignal | undefined)[] = [];
	const emptyResult = { name: "", task: "", summary: "", exitCode: 0, elapsed: 0 };
	const emptyWatch = async () => emptyResult;

	const runtime: ResumeToolRuntime = {
		isMuxAvailable: () => true,
		isHerdrAppSetup: () => true,
		getShellReadyDelayMs: () => 0,
		watchBackgroundSubagent: emptyWatch,
		watchSubagent: emptyWatch,
		getWatcherSignal: (_running, controller) => controller.signal,
		startWidgetRefresh: () => {},
		getContextWindow: () => undefined,
		runningSubagents: new Map(),
		wireSubagentSteerBack: () => {},
		getLaunchedSubagentResult: async (running, signal) => {
			awaited.push(running);
			signals.push(signal);

			return { content: [{ type: "text", text: "completed" }], details: { status: "completed" } };
		},
	};

	const recorder = new ExtensionRecorder();
	registerSubagentResumeTool(recorder, () => true, runtime);
	const tool = recorder.tools.get("subagent_resume");

	if (!tool) throw new Error("subagent_resume tool was not registered");

	const awaitTrackingRuntime: AwaitTrackingRuntime = { tool, awaited, signals };

	return awaitTrackingRuntime;
}

function withFakePi<T>(bin: string, run: () => Promise<T>) {
	const original = process.env.PI_SUBAGENT_PI_COMMAND;
	process.env.PI_SUBAGENT_PI_COMMAND = bin;

	return run().finally(() => {
		if (original == null) delete process.env.PI_SUBAGENT_PI_COMMAND;
		else process.env.PI_SUBAGENT_PI_COMMAND = original;
	});
}

void describe("subagent_resume from a headless parent", () => {
	afterEach(() => resetSubagentState());

	void it("awaits an async resume and does not end the turn when the parent has no UI", async () => {
		const dir = createTestDir();
		const bin = writeExecutable(dir, "quiet-pi", "#!/usr/bin/env bash\nexit 0\n");
		await withFakePi(bin, async () => {
			const sessionFile = writeAsyncChildSession(dir);
			const { tool, awaited } = registerResumeTool();

			const result = await tool.execute("call-1", { sessionFile }, undefined, undefined, toolContext({ hasUI: false }));

			assert.equal(awaited.length, 1, "a headless parent must wait for the resumed child");
			assert.equal(awaited[0].blocking, true);
			assert.equal(awaited[0].async, false);
			assert.deepEqual(getSubagentBatchStopMetadata(), {});
			assert.equal(detailsOf(result).status, "completed");
			assert.equal(result.terminate, undefined);
		});
	});

	void it("ends a synchronous resume's wait when a parent's interrupt aborts the call, so the grandchild stops with it (plan section 4)", async () => {
		const dir = createTestDir();
		const bin = writeExecutable(dir, "quiet-pi", "#!/usr/bin/env bash\nexit 0\n");
		await withFakePi(bin, async () => {
			const sessionFile = writeAsyncChildSession(dir);
			const { tool, signals } = registerResumeTool();
			const call = new AbortController();

			await tool.execute("call-1", { sessionFile }, call.signal, undefined, toolContext({ hasUI: false }));
			holdTestInterrupt();
			call.abort();

			assert.equal(signals.length, 1, "the resume waited for its child");
			assert.equal(signals[0]?.aborted, true, "the wait sees the interrupt's abort");
		});
	});

	void it("keeps an async resume detached when the parent has a UI, also in a process started as pi @<task file>", async () => {
		const dir = createTestDir();
		const bin = writeExecutable(dir, "quiet-pi", "#!/usr/bin/env bash\nexit 0\n");
		await withFakePi(bin, async () => {
			const sessionFile = writeAsyncChildSession(dir);
			const { tool, awaited } = registerResumeTool();

			const result = await tool.execute("call-1", { sessionFile }, undefined, undefined, toolContext({ hasUI: true }));

			assert.equal(awaited.length, 0);
			assert.equal(detailsOf(result).status, "started");
			assert.equal(result.terminate, true);
		});
	});
});
