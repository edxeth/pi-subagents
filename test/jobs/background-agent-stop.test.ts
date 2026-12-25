import { existsSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { findJob, stopAllJobs } from "../../src/jobs/background-jobs.ts";
import { registerBackgroundCommandTool } from "../../src/jobs/command/background-command.ts";
import { registerSessionBash } from "../../src/jobs/command/session-bash.ts";
import { EXEC_COMMAND_TOOL_NAME } from "../../src/tools/tool-names.ts";
import { afterEach, assert, createTestDir, describe, it, waitUntil, usePrivateAgentDir } from "../support/index.ts";
import { extensionContext, recordingUi, runStartEvent, toolContext } from "../support/extension-context.ts";
import { ExtensionRecorder } from "../support/extension-recorder.ts";
import { callableTools, piExecuteTool } from "../support/pi-execute-tool.ts";
import { rendererTheme } from "../support/theme.ts";

usePrivateAgentDir();

const WAIT_MS = 5000;

const QUIET = "No exit message will wake you unless the stop fails.";
const LONG_COMMAND = "sleep 30";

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

function exits(recorder: ReturnType<typeof registered>["recorder"]) {
	return recorder.sentMessages.filter((entry) => entry.message.customType === "background_command_exit");
}

void describe("exec_command stop by the agent itself", () => {
	afterEach(async () => {
		await stopAllJobs();
	});

	void it("records the exit message of a stop the agent asked for without starting a turn, shows it, and says so in the stop result", async () => {
		const { recorder, ctx, tool } = registeredTool();
		const id = idOf(text(await tool.execute("start", startArgs(LONG_COMMAND), undefined, undefined, ctx)));
		const stopped = text(await tool.execute("stop", { action: "stop", id }, undefined, undefined, ctx));

		assert.match(stopped, new RegExp(`^Stopping job ${id}: SIGTERM now, SIGKILL after 2 s\\. ${QUIET}$`));
		await waitUntil(() => exits(recorder).length === 1, "the exit message", WAIT_MS);
		const [sent] = exits(recorder);

		assert.ok(sent);
		assert.deepEqual(sent.options, { deliverAs: "steer", triggerTurn: false });
		assert.equal(sent.message.display, true, "the operator still sees the exit box");
		const content: unknown = sent.message.content;

		assert.match(String(content), new RegExp(`^Background job ${id} \\(Test job\\) stopped after `));
		const again = text(await tool.execute("again", { action: "stop", id }, undefined, undefined, ctx));

		assert.match(again, new RegExp(`^Job ${id} stopped after \\d+s; nothing to stop\\.$`));
	});

	void it("answers a second stop while the group still stops with already stopping", async () => {
		const { cwd, ctx, tool } = registeredTool();
		const command = "(trap '' TERM; echo held > held; sleep 30) & wait";
		const id = idOf(text(await tool.execute("start", startArgs(command), undefined, undefined, ctx)));

		await waitUntil(() => existsSync(join(cwd, "held")), "the TERM-proof child", WAIT_MS);
		await tool.execute("stop", { action: "stop", id }, undefined, undefined, ctx);
		const job = findJob(id);

		await waitUntil(() => job?.exitCode !== undefined, "the shell's exit while its child holds the group", WAIT_MS);
		assert.equal(job?.state, "running");
		const again = text(await tool.execute("again", { action: "stop", id }, undefined, undefined, ctx));

		assert.equal(again, `Job ${id} is already stopping. ${QUIET}`);
	});

	void it("still wakes the agent for a job that its time limit stopped or that exited by itself", async () => {
		const { recorder, ctx, tool } = registeredTool();

		await tool.execute("timed", { ...startArgs(LONG_COMMAND), timeout: 1 }, undefined, undefined, ctx);
		await tool.execute("exits", startArgs("exit 3"), undefined, undefined, ctx);
		await waitUntil(() => exits(recorder).length === 2, "both exit messages", WAIT_MS);

		for (const sent of exits(recorder)) assert.deepEqual(sent.options, { deliverAs: "steer", triggerTurn: true });
	});

	void it("does not promise a quiet exit when its stop loses to the time limit, and the exit message wakes", async () => {
		const { recorder, ctx, tool } = registeredTool();
		const stubborn = "trap '' TERM; while true; do sleep 0.1; done";

		const id = idOf(
			text(await tool.execute("timed", { ...startArgs(stubborn), timeout: 1 }, undefined, undefined, ctx)),
		);

		await waitUntil(() => findJob(id)?.stopRequested === "timed-out", "the time limit's stop", WAIT_MS);
		const stopped = text(await tool.execute("stop", { action: "stop", id }, undefined, undefined, ctx));

		assert.doesNotMatch(stopped, new RegExp(QUIET));
		await waitUntil(() => exits(recorder).length === 1, "the exit message", WAIT_MS * 2);
		assert.deepEqual(exits(recorder)[0]?.options, { deliverAs: "steer", triggerTurn: true });
	});
});
