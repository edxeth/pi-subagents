import { Type } from "typebox";
import { Value } from "typebox/value";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { registerBackgroundCommandTool } from "../../src/jobs/command/background-command.ts";
import { registerSessionBash } from "../../src/jobs/command/session-bash.ts";
import { EXEC_COMMAND_TOOL_NAME } from "../../src/tools/tool-names.ts";
import { afterEach, assert, createTestDir, describe, it, usePrivateAgentDir } from "../support/index.ts";
import { LONG_COMMAND } from "../support/job-waits.ts";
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

const NOTE = Type.Object({ display: Type.Object({ job: Type.Object({ note: Type.String() }) }) });

void describe("exec_command time limit of a running job", () => {
	afterEach(async () => {
		await endStartedJobs();
	});

	void it("tells the model and the operator the limit beside the elapsed time in a status and the list, and a job without one as before", async () => {
		const { ctx, tool } = registeredTool();

		const limited = idOf(
			text(await tool.execute("limited", { ...startArgs(LONG_COMMAND), timeout: 1800 }, undefined, undefined, ctx)),
		);

		const plain = idOf(text(await tool.execute("plain", startArgs(LONG_COMMAND), undefined, undefined, ctx)));
		const limitedStatus = await tool.execute("s1", { action: "status", id: limited }, undefined, undefined, ctx);

		assert.match(
			text(limitedStatus),
			new RegExp(`^Job ${limited} \\(Test job\\) running for \\d+s of its 30m limit\\. `),
		);
		assert.ok(Value.Check(NOTE, limitedStatus.details));
		assert.match(limitedStatus.details.display.job.note, /^running \d+s of 30m · /);
		const plainStatus = await tool.execute("s2", { action: "status", id: plain }, undefined, undefined, ctx);

		assert.match(text(plainStatus), new RegExp(`^Job ${plain} \\(Test job\\) running for \\d+s\\. `));
		assert.ok(Value.Check(NOTE, plainStatus.details));
		assert.match(plainStatus.details.display.job.note, /^running \d+s · /);
		const list = text(await tool.execute("list", { action: "status" }, undefined, undefined, ctx));

		assert.match(
			list,
			new RegExp(`^${limited} \\(Test job\\) running for \\d+s of its 30m limit: ${LONG_COMMAND}$`, "m"),
		);
		assert.match(list, new RegExp(`^${plain} \\(Test job\\) running for \\d+s: ${LONG_COMMAND}$`, "m"));
	});
});
