import type { TextContent } from "@earendil-works/pi-ai";
import { afterEach, describe, it } from "node:test";
import type { ResumeServiceRuntime } from "../../src/runtime/resume-service.ts";
import { watchBackgroundSubagent, watchSubagent } from "../../src/runtime/wiring.ts";
import { registerSubagentResumeTool } from "../../src/tools/resume-tool.ts";
import type { SubagentResult } from "../../src/types.ts";
import { writeChildIdentity } from "../../src/worktree/record.ts";
import { isolateAmbientSpawnGrant } from "../support/ambient-spawn-grant.ts";
import { isolateGitForSuite } from "../support/git-repository.ts";
import { assert } from "../support/index.ts";
import { toolContext } from "../support/extension-context.ts";
import { ExtensionRecorder } from "../support/extension-recorder.ts";
import { resetSubagentStateForTest } from "../support/project.ts";
import { killFixtureGroups, reapedIdentity } from "../support/process-groups.ts";
import type { Fixture } from "../support/worktree-launch.ts";
import { childExited, launchBackground, startWriter, useFakePi, worktreeOf } from "../support/worktree-run-end.ts";

isolateAmbientSpawnGrant();

function resumeRuntime(fixture: Fixture) {
	const runtime: ResumeServiceRuntime = {
		isMuxAvailable: () => true,
		isHerdrAppSetup: () => true,
		getShellReadyDelayMs: () => 0,
		watchBackgroundSubagent,
		watchSubagent,
		getWatcherSignal: (_running, controller) => controller.signal,
		startWidgetRefresh: () => {},
		getContextWindow: () => undefined,
		runningSubagents: new Map(),
		getParentSession: () => ({ sessionId: "resuming-parent-session", sessionFile: fixture.parentSession }),
	};

	return runtime;
}

void describe("subagent_resume result of a worktree child", () => {
	isolateGitForSuite();

	afterEach(() => {
		killFixtureGroups();
		resetSubagentStateForTest();
	});

	void it("names the child branch when the resume returns before the child ends", async () => {
		const fixture = startWriter("background");
		useFakePi(":");
		const running = await launchBackground(fixture);
		await childExited(running);
		const worktree = worktreeOf(running);
		await writeChildIdentity(worktree.recordsFolder, await reapedIdentity());
		await worktree.claim.release();

		const runs: Promise<SubagentResult>[] = [];
		const recorder = new ExtensionRecorder();

		registerSubagentResumeTool(recorder, () => true, {
			...resumeRuntime(fixture),
			wireSubagentSteerBack: (_pi, _running, promise) => runs.push(promise),
			getLaunchedSubagentResult: () => Promise.reject(new Error("an async resume returns before the child ends")),
		});

		const tool = recorder.tools.get("subagent_resume");
		assert.ok(tool, "the resume tool is registered");

		const result = await tool.execute(
			"resume-call",
			{ sessionFile: running.sessionFile, task: "Continue." },
			undefined,
			undefined,
			toolContext({ hasUI: true, cwd: fixture.repo }),
		);

		const text = result.content.find((block): block is TextContent => block.type === "text")?.text;

		assert.equal(
			text,
			`Session "${running.name}" resumed. Its report arrives later as a steer message: do not poll, and do not assume its results before it appears. It edits its own worktree on branch ${worktree.record.branch}; its work reaches your checkout when you integrate the handoff in its result.`,
		);
		await Promise.all(runs);
	});
});
