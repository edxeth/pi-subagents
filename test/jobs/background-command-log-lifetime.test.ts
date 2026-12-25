import { existsSync, mkdirSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import { removeSessionJobLogFolder } from "../../src/jobs/log/background-job-log-retention.ts";
import { jobRecordsDir, readJobRecords } from "../../src/jobs/background-job-records.ts";
import { findJob } from "../../src/jobs/background-jobs.ts";
import { stopBackgroundJobsAtSessionEnd } from "../../src/jobs/background-jobs-session-end.ts";
import { registerBackgroundCommandTool } from "../../src/jobs/command/background-command.ts";
import { registerSessionBash } from "../../src/jobs/command/session-bash.ts";
import { EXEC_COMMAND_TOOL_NAME } from "../../src/tools/tool-names.ts";
import { afterEach, assert, createTestDir, describe, it, usePrivateAgentDir } from "../support/index.ts";
import { jobsReach, LONG_COMMAND } from "../support/job-waits.ts";
import { endStartedJobs } from "../support/started-processes.ts";
import { extensionContext, runStartEvent, toolContext } from "../support/extension-context.ts";
import { ExtensionRecorder } from "../support/extension-recorder.ts";
import { callableTools, piExecuteTool } from "../support/pi-execute-tool.ts";

usePrivateAgentDir();

function registeredTool() {
	const recorder = new ExtensionRecorder();
	const cwd = createTestDir();

	process.env.PI_SUBAGENT_CACHE_DIR = join(cwd, "artifact-root");
	process.env.PI_JOB_LOG_TEMP_ROOT = join(cwd, "job-logs");
	mkdirSync(process.env.PI_JOB_LOG_TEMP_ROOT, { mode: 0o700 });
	recorder.builtinToolNames.add("bash");
	recorder.setActiveTools(["bash"]);
	registerBackgroundCommandTool(recorder.api, () => true, registerSessionBash(recorder.api));
	recorder.emit({ type: "session_start", reason: "startup" }, extensionContext({ cwd }));
	recorder.emit(runStartEvent(cwd), extensionContext({ cwd }));
	let caller = "";

	const ctx: ReturnType<typeof toolContext> = toolContext({
		hasUI: false,
		cwd,
		tools: callableTools(["bash"]),
		executeTool: piExecuteTool(
			recorder,
			() => caller,
			() => ctx,
		),
	});

	const registered = recorder.tools.get(EXEC_COMMAND_TOOL_NAME);

	assert.ok(registered, "the tool is registered");

	const tool = {
		execute: (...args: Parameters<typeof registered.execute>) => {
			caller = args[0];

			return registered.execute(...args);
		},
	};

	return { cwd, ctx, tool };
}

function startArgs(command: string) {
	return { action: "start", title: "Test job", command } satisfies { action: "start"; title: string; command: string };
}

function text(result: { content: Array<{ type: string; text?: string }> }) {
	return result.content.map((block) => block.text ?? "").join("\n");
}

function idOf(startText: string) {
	const match = /Started job (j-[0-9a-f]{4})/.exec(startText);

	assert.ok(match, `a job id in: ${startText}`);

	return match[1];
}

void describe("exec_command log lifetime", () => {
	afterEach(async () => {
		await endStartedJobs();
	});

	void it("the session's end stops its running job, then deletes the session's job log folder with the log", async () => {
		const { cwd, ctx, tool } = registeredTool();
		const id = idOf(text(await tool.execute("c1", startArgs(LONG_COMMAND), undefined, undefined, ctx)));
		const logPath = findJob(id)?.logPath ?? "";

		assert.ok(existsSync(logPath));
		await stopBackgroundJobsAtSessionEnd();
		assert.deepEqual(readJobRecords(jobRecordsDir(cwd)), [], "the stopped job's crash record is gone");
		assert.deepEqual(await removeSessionJobLogFolder(), { kind: "removed", folder: dirname(logPath) });
		assert.equal(existsSync(dirname(logPath)), false);
	});

	void it("a status of a job whose log is gone says that job logs are removed when their session ends", async () => {
		const { ctx, tool } = registeredTool();
		const id = idOf(text(await tool.execute("c1", startArgs("echo logged"), undefined, undefined, ctx)));

		await jobsReach(() => findJob(id)?.state === "exited");
		const logPath = findJob(id)?.logPath ?? "";

		rmSync(logPath);
		const status = text(await tool.execute("c2", { action: "status", id }, undefined, undefined, ctx));

		assert.ok(
			status.includes(
				`Its log ${logPath} is gone: job logs live in the temp folder and are removed when their top-level session ends`,
			),
			status,
		);
	});
});
