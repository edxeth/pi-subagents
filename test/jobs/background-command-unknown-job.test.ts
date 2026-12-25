import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { findJob } from "../../src/jobs/background-jobs.ts";
import { registerBackgroundCommandTool } from "../../src/jobs/command/background-command.ts";
import { registerSessionBash } from "../../src/jobs/command/session-bash.ts";
import { EXEC_COMMAND_TOOL_NAME } from "../../src/tools/tool-names.ts";
import { afterEach, assert, createTestDir, describe, it, usePrivateAgentDir } from "../support/index.ts";
import { jobsReach, LONG_COMMAND } from "../support/job-waits.ts";
import { endStartedJobs } from "../support/started-processes.ts";
import { extensionContext, recordingUi, runStartEvent, toolContext } from "../support/extension-context.ts";
import { ExtensionRecorder } from "../support/extension-recorder.ts";
import { callableTools, piExecuteTool } from "../support/pi-execute-tool.ts";
import { rendererTheme } from "../support/theme.ts";

usePrivateAgentDir();

function registered(shouldRegister: (name: string) => boolean = () => true) {
	const recorder = new ExtensionRecorder();
	const cwd = createTestDir();

	process.env.PI_SUBAGENT_CACHE_DIR = join(cwd, "artifact-root");
	process.env.PI_JOB_LOG_TEMP_ROOT = join(cwd, "job-logs");
	mkdirSync(process.env.PI_JOB_LOG_TEMP_ROOT, { mode: 0o700 });

	recorder.builtinToolNames.add("bash");
	recorder.setActiveTools(["bash"]);
	registerBackgroundCommandTool(recorder.api, shouldRegister, registerSessionBash(recorder.api));
	recorder.emit(
		{ type: "session_start", reason: "startup" },
		extensionContext({ cwd, ui: recordingUi({ theme: rendererTheme() }) }),
	);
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

	const backgroundTool = recorder.tools.get(EXEC_COMMAND_TOOL_NAME);

	const tool = backgroundTool && {
		...backgroundTool,
		execute: (...args: Parameters<typeof backgroundTool.execute>) => {
			caller = args[0];

			return backgroundTool.execute(...args);
		},
	};

	return { recorder, cwd, ctx, tool };
}

function registeredTool() {
	const { recorder, cwd, ctx, tool } = registered();

	assert.ok(tool, "the tool is registered");

	return { recorder, cwd, ctx, tool };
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

void describe("exec_command unknown jobs", () => {
	afterEach(async () => {
		await endStartedJobs();
	});

	void it("unknown status and stop list running jobs before ended jobs, or say there are none", async () => {
		const { ctx, tool } = registeredTool();

		await assert.rejects(
			tool.execute("empty", { action: "status", id: "missing" }, undefined, undefined, ctx),
			/No job was started in this session/,
		);
		const ended = idOf(text(await tool.execute("ended", startArgs("exit 4"), undefined, undefined, ctx)));

		await jobsReach(() => findJob(ended)?.state === "exited");
		const running = idOf(text(await tool.execute("running", startArgs(LONG_COMMAND), undefined, undefined, ctx)));

		await Promise.all(
			(["status", "stop"] as const).map((action) =>
				assert.rejects(tool.execute(action, { action, id: "missing" }, undefined, undefined, ctx), (error: Error) => {
					assert.match(error.message, /No job missing in this session/);
					assert.match(error.message, new RegExp(`${running} \\(Test job\\) running for`));
					assert.match(error.message, new RegExp(`${ended} \\(Test job\\) exited 4 after`));
					assert.ok(error.message.indexOf(running) < error.message.indexOf(ended));

					return true;
				}),
			),
		);
	});

	void it("unknown job diagnostics cap the list at twenty and count omitted jobs", async () => {
		const { ctx, tool } = registeredTool();

		await Array.from({ length: 21 }, (_, i) => i).reduce(
			(previous, i) => previous.then(() => tool.execute(`start-${i}`, startArgs("true"), undefined, undefined, ctx)),
			Promise.resolve<Awaited<ReturnType<typeof tool.execute>> | undefined>(undefined),
		);
		await assert.rejects(
			tool.execute("missing", { action: "stop", id: "missing" }, undefined, undefined, ctx),
			(error: Error) => {
				assert.equal((error.message.match(/\(Test job\)/g) ?? []).length, 20);
				assert.match(error.message, /1 more job omitted\./);

				return true;
			},
		);
	});
});
