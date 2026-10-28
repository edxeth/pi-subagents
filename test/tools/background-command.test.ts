import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { findJob, runningJobCount, stopAllJobs } from "../../src/runtime/background-jobs.ts";
import {
	registerBackgroundCommandTool,
	stopBackgroundJobsAtSessionEnd,
	unprovenStopWarning,
} from "../../src/tools/background-command.ts";
import {
	BACKGROUND_COMMAND_TOOL_NAME,
	ORCHESTRATOR_ALLOWED_TOOL_NAMES,
	PI_SUBAGENTS_TOOL_NAMES,
} from "../../src/tools/tool-names.ts";
import {
	afterEach,
	assert,
	createTestDir,
	describe,
	ExtensionRecorder,
	extensionContext,
	it,
	toolContext,
	waitUntil,
} from "../support/index.ts";

/** Long enough for a job's end on a loaded machine. */
const WAIT_MS = 5000;

/** Real processes: a `sleep` outlives the test unless the job is stopped. */
const LONG_COMMAND = "sleep 30";

interface ExitMessage {
	customType: string;
	content: unknown;
	details?: unknown;
}

function registered(shouldRegister: (name: string) => boolean = () => true) {
	const recorder = new ExtensionRecorder();
	const cwd = createTestDir();

	registerBackgroundCommandTool(recorder.api, shouldRegister);
	// A session starts before any tool call, as in Pi.
	recorder.emit({ type: "session_start", reason: "startup" }, extensionContext({ cwd }));
	const ctx = toolContext({ hasUI: false, cwd });
	const tool = recorder.tools.get(BACKGROUND_COMMAND_TOOL_NAME);

	return { recorder, cwd, ctx, tool };
}

/** The registered tool, for the cases that call it. */
function registeredTool() {
	const { recorder, cwd, ctx, tool } = registered();

	assert.ok(tool, "the tool is registered");

	return { recorder, cwd, ctx, tool };
}

function text(result: { content: Array<{ type: string; text?: string }> }): string {
	return result.content.map((block) => block.text ?? "").join("\n");
}

async function exitMessage(recorder: ExtensionRecorder): Promise<ExitMessage> {
	const exit = () => recorder.sentMessages.find((entry) => entry.message.customType === "background_command_exit");

	await waitUntil(() => exit() !== undefined, "the exit message", WAIT_MS);
	const sent = exit();

	assert.ok(sent);
	assert.deepEqual(sent.options, { deliverAs: "steer", triggerTurn: true });
	assert.equal(sent.message.display, true);

	return sent.message;
}

function idOf(startText: string): string {
	const match = /Started job (j-[0-9a-f]{4})/.exec(startText);

	assert.ok(match, `a job id in: ${startText}`);

	return match[1];
}

void describe("background_command", () => {
	afterEach(async () => {
		await stopAllJobs();
	});

	void it("is registered as a direct tool outside the orchestrator allowlist and the worktree guard's exempt list", () => {
		const { tool } = registered();

		assert.ok(tool, "the tool is registered");
		assert.equal(tool.exposure, undefined, "Pi's default exposure, direct: a codemode script may call it too");
		assert.match(tool.description, /background/);
		assert.equal(ORCHESTRATOR_ALLOWED_TOOL_NAMES.has(BACKGROUND_COMMAND_TOOL_NAME), false);
		assert.equal(PI_SUBAGENTS_TOOL_NAMES.includes(BACKGROUND_COMMAND_TOOL_NAME), false);
		assert.equal(registered(() => false).tool, undefined, "deny-tools removes it");
	});

	void it("start returns at once, and the exit status with the end of the log arrives as a steer that starts a turn", async () => {
		const { recorder, cwd, ctx, tool } = registeredTool();
		const startedAt = Date.now();

		const result = await tool.execute(
			"call-1",
			{ action: "start", command: "echo one; echo two; echo three 1>&2; exit 2" },
			undefined,
			undefined,
			ctx,
		);

		const id = idOf(text(result));

		assert.ok(Date.now() - startedAt < 1000, "the start call does not wait for the command");
		assert.match(text(result), /Log: .*background-command.*\.log/);
		assert.match(text(result), /arrive as a message/);
		assert.equal(findJob(id)?.cwd, cwd);
		const message = await exitMessage(recorder);

		assert.match(String(message.content), new RegExp(`Background job ${id} ended: exit 2 after `));
		assert.match(String(message.content), /Command: echo one; echo two; echo three 1>&2; exit 2/);
		assert.match(String(message.content), /last 3 lines\):\none\ntwo\nthree$/);
		assert.deepEqual(message.details, { id, state: "exited", exitCode: 2, logPath: findJob(id)?.logPath });
		assert.equal(runningJobCount(), 0);
	});

	void it("status shows a running job's log so far, every job without an id, and the end of an ended job", async () => {
		const { ctx, tool } = registeredTool();

		const first = idOf(
			text(await tool.execute("c1", { action: "start", command: "echo hello; sleep 30" }, undefined, undefined, ctx)),
		);

		const second = idOf(
			text(await tool.execute("c2", { action: "start", command: "echo bye; exit 4" }, undefined, undefined, ctx)),
		);

		await new Promise((resolve) => setTimeout(resolve, 300));
		const running = text(await tool.execute("c3", { action: "status", id: first, tail: 5 }, undefined, undefined, ctx));

		assert.match(
			running,
			new RegExp(`^Job ${first} running for \\d+s: echo hello; sleep 30\\. Log: .*\\(last 1 line\\):\\nhello$`),
		);
		const ended = text(await tool.execute("c4", { action: "status", id: second }, undefined, undefined, ctx));

		assert.match(
			ended,
			new RegExp(`^Job ${second} ended: exit 4 after \\d+s: echo bye; exit 4\\. Log: .*\\(last 1 line\\):\\nbye$`),
		);
		const all = text(await tool.execute("c5", { action: "status" }, undefined, undefined, ctx));

		const lines = all.split("\n");

		assert.equal(lines.length, 2);
		assert.ok(lines[0].startsWith(`${first} running for `), lines[0]);
		assert.ok(lines[1].startsWith(`${second} ended: exit 4 after `), lines[1]);
	});

	void it("stop ends a running job, and the exit message says it was stopped", async () => {
		const { recorder, ctx, tool } = registeredTool();

		const id = idOf(
			text(await tool.execute("c1", { action: "start", command: LONG_COMMAND }, undefined, undefined, ctx)),
		);

		const stopped = text(await tool.execute("c2", { action: "stop", id }, undefined, undefined, ctx));

		assert.match(
			stopped,
			new RegExp(`^Stopping job ${id}: SIGTERM now, SIGKILL after 2 s\\. Its exit message follows\\.$`),
		);
		const message = await exitMessage(recorder);

		assert.match(String(message.content), new RegExp(`^Background job ${id} stopped after `));
		const again = text(await tool.execute("c3", { action: "stop", id }, undefined, undefined, ctx));

		assert.match(again, new RegExp(`^Job ${id} already ended \\(stopped after \\d+s\\)\\.$`));
	});

	void it("a job whose shell a signal from outside ended says so instead of an exit code", async () => {
		const { recorder, ctx, tool } = registeredTool();

		const id = idOf(
			text(await tool.execute("c1", { action: "start", command: LONG_COMMAND }, undefined, undefined, ctx)),
		);

		const pid = findJob(id)?.pid;

		assert.ok(pid !== undefined);
		process.kill(pid, "SIGKILL");
		const message = await exitMessage(recorder);

		assert.match(String(message.content), new RegExp(`^Background job ${id} ended by SIGKILL after `));
	});

	void it("a time limit ends the job, and the exit message names it", async () => {
		const { recorder, ctx, tool } = registeredTool();

		const id = idOf(
			text(await tool.execute("c1", { action: "start", command: LONG_COMMAND, timeout: 1 }, undefined, undefined, ctx)),
		);

		const message = await exitMessage(recorder);

		assert.match(
			String(message.content),
			new RegExp(`^Background job ${id} timed out after 1 s \\(its time limit\\)\\.`),
		);
	});

	void it("refuses a start without a command, a status or stop of an unknown job, and a stop without an id", async () => {
		const { ctx, tool } = registeredTool();

		await assert.rejects(
			tool.execute("c1", { action: "start" }, undefined, undefined, ctx),
			/action start needs a command/,
		);
		await assert.rejects(
			tool.execute("c2", { action: "status", id: "j-0000" }, undefined, undefined, ctx),
			/No job j-0000/,
		);
		await assert.rejects(tool.execute("c3", { action: "stop" }, undefined, undefined, ctx), /action stop needs the id/);
		assert.equal(
			text(await tool.execute("c4", { action: "status" }, undefined, undefined, ctx)),
			"No job was started in this session.",
		);
	});

	void it("a start whose call was already stopped starts nothing", async () => {
		const { ctx, tool } = registeredTool();
		const controller = new AbortController();

		controller.abort();
		await assert.rejects(
			tool.execute("c1", { action: "start", command: "true" }, controller.signal, undefined, ctx),
			/stopped before the job started/,
		);
		assert.equal(runningJobCount(), 0);
	});

	void it("the session's end stops the jobs and waits for them, without an exit message", async () => {
		const { recorder, ctx, tool } = registeredTool();

		const id = idOf(
			text(await tool.execute("c1", { action: "start", command: LONG_COMMAND }, undefined, undefined, ctx)),
		);

		await stopBackgroundJobsAtSessionEnd();
		assert.equal(findJob(id), undefined, "the next session in this process does not see it");
		assert.equal(runningJobCount(), 0);
		await new Promise((resolve) => setTimeout(resolve, 50));
		assert.equal(recorder.sentMessages.length, 0, "nobody reads a job's end at the session's end");
		assert.equal(
			text(await tool.execute("c2", { action: "status" }, undefined, undefined, ctx)),
			"No job was started in this session.",
		);
	});

	void it("the session's end names a job whose process group was not seen stopped, so a user can stop it by hand", async () => {
		const warnings: string[] = [];

		const job = {
			id: "j-dead",
			command: "sleep 30",
			cwd: "/tmp",
			logPath: "/tmp/j-dead.log",
			pid: 4242,
			startedAt: 0,
			state: "stopped" as const,
		};

		await stopBackgroundJobsAtSessionEnd(
			(message) => warnings.push(message),
			async () => [job],
		);
		assert.deepEqual(warnings, [unprovenStopWarning(job)]);
		assert.match(
			warnings[0],
			/^\[pi-subagents\] background job j-dead \(process group 4242\) was not seen stopped at the session's end; stop it by hand if it still runs: sleep 30$/,
		);
	});

	void it("writes the log under the session's artifact folder", async () => {
		const { ctx, tool } = registeredTool();

		const id = idOf(
			text(await tool.execute("c1", { action: "start", command: "echo logged" }, undefined, undefined, ctx)),
		);

		const logPath = findJob(id)?.logPath ?? "";

		assert.ok(logPath.includes(join("background-command", `${id}.log`)), logPath);
		await new Promise((resolve) => setTimeout(resolve, 200));
		assert.ok(existsSync(logPath));
		assert.equal(readFileSync(logPath, "utf8"), "logged\n");
	});
});
