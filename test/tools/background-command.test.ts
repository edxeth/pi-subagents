import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { Type } from "typebox";
import { Value } from "typebox/value";
import { getProjectArtifactsDir } from "../../src/artifact-storage.ts";
import { jobRecordsDir, readJobRecords } from "../../src/runtime/background-job-records.ts";
import { sweepLeftoverJobs } from "../../src/runtime/background-job-sweep.ts";
import { findJob, runningJobCount, stopAllJobs } from "../../src/runtime/background-jobs.ts";
import { readProcessStart } from "../../src/runtime/process-group-liveness.ts";
import { stopBackgroundJobsAtSessionEnd, unprovenStopWarning } from "../../src/runtime/background-jobs-session-end.ts";
import { registerBackgroundCommandTool } from "../../src/tools/background-command.ts";
import {
	BACKGROUND_COMMAND_TOOL_NAME,
	ORCHESTRATOR_ALLOWED_TOOL_NAMES,
	PI_SUBAGENTS_TOOL_NAMES,
} from "../../src/tools/tool-names.ts";
import { mock } from "node:test";
import { afterEach, assert, createTestDir, describe, it, waitUntil, writeExecutable } from "../support/index.ts";
import { extensionContext, recordingUi, runStartEvent, toolContext } from "../support/extension-context.ts";
import { ExtensionRecorder } from "../support/extension-recorder.ts";
import { callableTools, piExecuteTool } from "../support/pi-execute-tool.ts";
import { rendererTheme } from "../support/theme.ts";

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

	// Logs and crash records are project artifacts: file them under the test's folder, not the user's history.
	process.env.PI_ARTIFACT_PROJECT_ROOT = join(cwd, "artifact-root");

	// Pi's built-in bash, turned on: a start runs as this session's bash call (ADR 0008).
	recorder.builtinToolNames.add("bash");
	recorder.setActiveTools(["bash"]);
	registerBackgroundCommandTool(recorder.api, shouldRegister);
	// A session starts before any tool call, as in Pi; its TUI has a theme, which the jobs widget draws with.
	recorder.emit(
		{ type: "session_start", reason: "startup" },
		extensionContext({ cwd, ui: recordingUi({ theme: rendererTheme() }) }),
	);
	// Pi's bash is taken over when a run starts (ADR 0008).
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

	const tool = recorder.tools.get(BACKGROUND_COMMAND_TOOL_NAME);

	if (tool) {
		const execute = tool.execute.bind(tool);

		// Pi names a nested call after the calling one: record which call is running.
		tool.execute = (id, ...rest) => {
			caller = id;

			return execute(id, ...rest);
		};
	}

	return { recorder, cwd, ctx, tool };
}

/** The registered tool, for the cases that call it. */
function registeredTool() {
	const { recorder, cwd, ctx, tool } = registered();

	assert.ok(tool, "the tool is registered");

	return { recorder, cwd, ctx, tool };
}

/** Runs until the test calls `release` on the job's folder: the job is still running wherever the test looks first. */
const UNTIL_RELEASED = "until [ -e release ]; do sleep 0.01; done";

function release(cwd: string): void {
	writeFileSync(join(cwd, "release"), "");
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
		assert.match(
			text(result),
			/arrive as a message by themselves and start your next turn if you are idle: keep working, or end your turn\./,
		);
		assert.match(text(result), /Use action status only for a job that seems stuck\.$/);
		assert.doesNotMatch(text(result), /until then/, "the start invites no status calls while the job runs");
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

		await waitUntil(() => findJob(second)?.state === "exited", "the second job's end", WAIT_MS);
		await waitUntil(
			() => readFileSync(findJob(first)?.logPath ?? "", "utf8") === "hello\n",
			"the first job's output",
			WAIT_MS,
		);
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

	void it("a start whose call is stopped while this process's birth is read starts nothing", async () => {
		const { cwd, ctx, tool } = registeredTool();
		const controller = new AbortController();
		const marker = join(cwd, "ran");
		const call = tool.execute("c1", { action: "start", command: `touch ${marker}` }, controller.signal, undefined, ctx);

		// The call has yielded to the birth lookup (ps); the stop lands before the spawn.
		controller.abort();
		await assert.rejects(call, /stopped before the job started/);
		assert.equal(runningJobCount(), 0);
		await new Promise((resolve) => setTimeout(resolve, 300));
		assert.equal(existsSync(marker), false, "the command never ran");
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
			logCuts: 0,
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
		await waitUntil(() => findJob(id)?.state === "exited", "the job's end", WAIT_MS);
		assert.ok(existsSync(logPath));
		assert.equal(readFileSync(logPath, "utf8"), "logged\n");
	});
	void it("names what the command left running in its group, stops it on request, and status shows it gone", async () => {
		const { recorder, ctx, tool } = registeredTool();

		const id = idOf(
			text(
				await tool.execute(
					"c1",
					{ action: "start", command: `${LONG_COMMAND} & echo $! > sleeper.pid; exit 0` },
					undefined,
					undefined,
					ctx,
				),
			),
		);

		const message = await exitMessage(recorder);
		const sleeper = Number(readFileSync(join(ctx.cwd, "sleeper.pid"), "utf8").trim());

		assert.match(
			String(message.content),
			new RegExp(
				`^Background job ${id} ended: exit 0 after \\d+s\\. Command: sleep 30 & echo \\$! > sleeper\\.pid; exit 0\\. ` +
					`Its process group still holds 1 running process the command left behind \\(pid ${sleeper}\\); ` +
					`stop it with background_command stop ${id}, or by hand\\. Log: `,
			),
		);
		assert.ok(
			Value.Check(Type.Object({ leftovers: Type.Object({ kind: Type.Literal("processes") }) }), message.details),
			JSON.stringify(message.details),
		);
		const status = text(await tool.execute("c2", { action: "status", id }, undefined, undefined, ctx));

		assert.match(
			status,
			new RegExp(`^Job ${id} ended: exit 0 after \\d+s: .*\\. Its process group still holds 1 running process`),
		);
		const stopped = text(await tool.execute("c3", { action: "stop", id }, undefined, undefined, ctx));

		assert.equal(
			stopped,
			`Stopping the 1 process job ${id} left behind (pid ${sleeper}): SIGTERM now, SIGKILL after 2 s. No exit message follows; a status shows when it is gone.`,
		);
		const deadline = Date.now() + WAIT_MS;
		let shown: string;

		do {
			// oxlint-disable-next-line no-await-in-loop -- each status is one look at the group; the loop ends when it shows the leftover gone.
			shown = text(await tool.execute("c4", { action: "status", id }, undefined, undefined, ctx));
		} while (shown.includes("left behind") && Date.now() < deadline);

		assert.match(
			shown,
			new RegExp(`^Job ${id} ended: exit 0 after \\d+s: .*\\. Log: `),
			"the status shows the leftover gone",
		);
		assert.equal(recorder.sentMessages.length, 1, "no second exit message");
		assert.match(
			text(await tool.execute("c5", { action: "stop", id }, undefined, undefined, ctx)),
			new RegExp(`^Job ${id} already ended \\(ended: exit 0 after \\d+s\\)\\.$`),
		);
	});

	void it("the exit message and a status say how often the log was cut at the limit", async () => {
		const { recorder, ctx, tool } = registeredTool();

		const id = idOf(
			text(
				await tool.execute(
					"c1",
					{ action: "start", command: `${UNTIL_RELEASED}; echo done` },
					undefined,
					undefined,
					ctx,
				),
			),
		);

		const job = findJob(id);

		assert.ok(job);
		// The cut itself is the registry's (src/runtime/test/background-jobs.test.ts); here the record says the log was cut.
		job.logCuts = 3;
		const status = text(await tool.execute("c2", { action: "status", id }, undefined, undefined, ctx));

		assert.match(status, /Log: .*\(empty; cut 3 times at 64 MiB\)$/);
		release(ctx.cwd);
		const message = await exitMessage(recorder);

		assert.match(String(message.content), /Log: .*\(last 1 line; cut 3 times at 64 MiB\):\ndone$/);
		assert.deepEqual(message.details, { id, state: "exited", exitCode: 0, logPath: job.logPath, logCuts: 3 });
	});

	void it("writes the crash record of a job under the project's folder, with the births of the job and this process, and removes it at the end", async () => {
		const { recorder, cwd, ctx, tool } = registeredTool();
		const startedAt = Date.now();

		const id = idOf(
			text(await tool.execute("c1", { action: "start", command: UNTIL_RELEASED }, undefined, undefined, ctx)),
		);

		const records = readJobRecords(jobRecordsDir(cwd));

		assert.equal(records.length, 1);
		assert.ok("record" in records[0], "readable");
		const { record } = records[0];

		assert.equal(record.jobId, id);
		assert.equal(record.sessionId, ctx.sessionManager.getSessionId());
		assert.equal(record.command, UNTIL_RELEASED);
		assert.equal(record.cwd, cwd);
		assert.equal(record.logPath, findJob(id)?.logPath);
		assert.equal(record.job.pid, findJob(id)?.pid);
		assert.ok(Math.abs(record.job.startedAt - startedAt) < 1000);
		assert.equal(record.owner.pid, process.pid);
		assert.ok(
			Math.abs(record.owner.startedAt - (await readProcessStart(process.pid))) <= 2000,
			"the owner's birth as ps sees it",
		);
		release(ctx.cwd);
		await exitMessage(recorder);
		assert.deepEqual(readJobRecords(jobRecordsDir(cwd)), [], "gone with the job");
	});

	void it("a job started after a clock step is left alone by a sweep under that clock: both births are read at the start", async () => {
		const { cwd, ctx, tool } = registeredTool();
		// An earlier start in this process has read this process's birth; the clock steps; a new job starts.
		await tool.execute("c0", { action: "start", command: "true" }, undefined, undefined, ctx);
		const realNow = Date.now;
		const stepped = mock.method(Date, "now", () => realNow() + 60_000);

		try {
			const id = idOf(
				text(await tool.execute("c1", { action: "start", command: LONG_COMMAND }, undefined, undefined, ctx)),
			);

			const notice = await sweepLeftoverJobs({ cwd, ownPid: -1 });

			assert.deepEqual(notice.stopped, [], JSON.stringify(notice));
			assert.equal(findJob(id)?.state, "running", "the job of this live session runs on");
		} finally {
			stepped.mock.restore();
		}
	});

	void it("with a ps that fails: the start warns and keeps no record, the exit message and a stop say the group is unconfirmed, and nothing is signaled", async () => {
		const { recorder, cwd, ctx, tool } = registeredTool();
		const bin = createTestDir();

		writeExecutable(bin, "ps", "#!/bin/sh\nexit 3\n");
		process.env.PATH = `${bin}:${process.env.PATH ?? ""}`;

		const result = text(
			await tool.execute(
				"c1",
				{ action: "start", command: `${LONG_COMMAND} & echo $! > sleeper.pid; exit 0` },
				undefined,
				undefined,
				ctx,
			),
		);

		const id = idOf(result);

		assert.match(
			result,
			/Warning: the crash record could not be written: this process's start could not be read: Command failed: ps -o etime= -p \d+; a crash of this session would not find the job\.$/,
		);
		assert.deepEqual(readJobRecords(jobRecordsDir(cwd)), [], "no record without the owner's birth");
		const message = await exitMessage(recorder);
		const sleeper = Number(readFileSync(join(ctx.cwd, "sleeper.pid"), "utf8").trim());
		const pid = findJob(id)?.pid;

		try {
			assert.match(
				String(message.content),
				new RegExp(
					`^Background job ${id} ended: exit 0 after \\d+s\\. Command: .*\\. Its process group \\(pgid ${pid}\\) still exists; ` +
						`ps could not confirm whether processes remain, so nothing was signaled\\. Log: `,
				),
			);
			assert.equal(
				text(await tool.execute("c2", { action: "stop", id }, undefined, undefined, ctx)),
				`Job ${id} already ended; ps could not confirm what its process group (pgid ${pid}) still holds, so nothing was signaled.`,
			);
			await new Promise((resolve) => setTimeout(resolve, 300));
			assert.equal(
				spawnSync("ps", ["-o", "stat=", "-p", String(sleeper)], { encoding: "utf8" }).status,
				3,
				"ps still fails",
			);
		} finally {
			process.kill(sleeper, "SIGKILL");
		}
	});

	void it("answers a stop that arrives while the exit scan reads the job's group with a stopping result", async () => {
		const { recorder, ctx, tool } = registeredTool();
		const bin = createTestDir();
		const realPs = spawnSync("sh", ["-c", "command -v ps"], { encoding: "utf8" }).stdout.trim();

		// A ps that answers a second late: the scan that follows the shell's exit stays pending that long.
		writeExecutable(bin, "ps", `#!/bin/sh\nsleep 1\nexec ${realPs} "$@"\n`);
		process.env.PATH = `${bin}:${process.env.PATH ?? ""}`;
		// A process left in the job's group: the scan after the shell's exit has a group to read.
		const command = `${LONG_COMMAND} & echo $! > sleeper.pid; exit 0`;
		const id = idOf(text(await tool.execute("c1", { action: "start", command }, undefined, undefined, ctx)));

		await waitUntil(() => existsSync(join(ctx.cwd, "sleeper.pid")), "the leftover's pid", WAIT_MS);
		const sleeper = Number(readFileSync(join(ctx.cwd, "sleeper.pid"), "utf8").trim());

		try {
			await waitUntil(() => findJob(id)?.exitCode === 0, "the shell's exit to be recorded", WAIT_MS);
			assert.equal(findJob(id)?.state, "running", "the exit scan is in progress");
			const stop = await tool.execute("c2", { action: "stop", id }, undefined, undefined, ctx);

			const stopping = Type.Object({
				action: Type.Literal("stop"),
				id: Type.Literal(id),
				state: Type.Literal("stopping"),
			});

			// The output schema is what a codemode script receives (ADR 0008).
			assert.ok(tool.outputSchema, "the tool declares its output schema");
			assert.ok(Value.Check(tool.outputSchema, stop.structuredContent), JSON.stringify(stop.structuredContent));
			assert.ok(Value.Check(stopping, stop.structuredContent), JSON.stringify(stop.structuredContent));
			await exitMessage(recorder);
		} finally {
			// The stop reaches the leftover by its identity; a failed assertion must not leave it running.
			spawnSync("kill", ["-KILL", String(sleeper)]);
		}
	});

	void it("a crash record that cannot be written is said in the start result; the job runs anyway", async () => {
		const { cwd, ctx, tool } = registeredTool();

		// A file where the records folder must be: the folder cannot be created.
		mkdirSync(join(jobRecordsDir(cwd), ".."), { recursive: true });
		writeFileSync(jobRecordsDir(cwd), "in the way");

		const result = text(
			await tool.execute("c1", { action: "start", command: LONG_COMMAND }, undefined, undefined, ctx),
		);

		const id = idOf(result);

		assert.match(
			result,
			/Warning: the crash record could not be written: .*; a crash of this session would not find the job\.$/,
		);
		assert.equal(findJob(id)?.state, "running");
	});

	void it("a job whose records folder is blocked still ends normally, and the exit message says the prune failed", async () => {
		const { recorder, cwd, ctx, tool } = registeredTool();

		mkdirSync(join(jobRecordsDir(cwd), ".."), { recursive: true });
		writeFileSync(jobRecordsDir(cwd), "in the way");

		const id = idOf(
			text(await tool.execute("c1", { action: "start", command: "echo fine" }, undefined, undefined, ctx)),
		);

		const message = await exitMessage(recorder);

		assert.match(
			String(message.content),
			new RegExp(
				`^Background job ${id} ended: exit 0 after \\d+s\\. Command: echo fine\\. The prune of the project's old job logs failed: ENOTDIR.*\\. Log: .*\\(last 1 line\\):\\nfine$`,
			),
		);
		assert.equal(runningJobCount(), 0);
	});

	void it("the prune at a job's end never takes the ending job's own log, however old and unrecorded", async () => {
		const { recorder, cwd, ctx, tool } = registeredTool();
		const eightDaysAgo = (Date.now() - 8 * 24 * 60 * 60 * 1000) / 1000;

		const id = idOf(
			text(
				await tool.execute(
					"c1",
					{ action: "start", command: `echo early; ${UNTIL_RELEASED}` },
					undefined,
					undefined,
					ctx,
				),
			),
		);

		const job = findJob(id);

		assert.ok(job);
		await waitUntil(() => readFileSync(job.logPath, "utf8") === "early\n", "the early output", WAIT_MS);
		// A job without a record (its owner's birth could not be read, say) whose last output is old: unprotected by anything else.

		for (const entry of readJobRecords(jobRecordsDir(cwd))) if ("record" in entry) rmSync(entry.path);
		utimesSync(job.logPath, eightDaysAgo, eightDaysAgo);
		release(ctx.cwd);
		const message = await exitMessage(recorder);

		assert.match(String(message.content), /Log: .*\(last 1 line\):\nearly$/);
		assert.equal(existsSync(job.logPath), true);
	});

	void it("the end of a job never prunes the log of a job whose leftover still runs", async () => {
		const { recorder, ctx, tool } = registeredTool();
		const eightDaysAgo = (Date.now() - 8 * 24 * 60 * 60 * 1000) / 1000;

		const withLeftover = idOf(
			text(
				await tool.execute("c1", { action: "start", command: `${LONG_COMMAND} & exit 0` }, undefined, undefined, ctx),
			),
		);

		await exitMessage(recorder);
		const log = findJob(withLeftover)?.logPath ?? "";

		utimesSync(log, eightDaysAgo, eightDaysAgo);
		idOf(text(await tool.execute("c2", { action: "start", command: "true" }, undefined, undefined, ctx)));
		await waitUntil(() => recorder.sentMessages.length === 2, "the second exit message", WAIT_MS);
		assert.equal(existsSync(log), true, "a leftover may still write to it");
		await tool.execute("c3", { action: "stop", id: withLeftover }, undefined, undefined, ctx);
	});

	void it("the end of a job prunes the project's old job logs, never a running job's", async () => {
		const { recorder, cwd, ctx, tool } = registeredTool();
		const artifacts = getProjectArtifactsDir(cwd);
		const oldLog = join(artifacts, "old-session", "background-command", "j-0000.log");
		const eightDaysAgo = (Date.now() - 8 * 24 * 60 * 60 * 1000) / 1000;

		mkdirSync(join(artifacts, "old-session", "background-command"), { recursive: true });
		writeFileSync(oldLog, "old output\n");
		utimesSync(oldLog, eightDaysAgo, eightDaysAgo);

		const running = idOf(
			text(await tool.execute("c1", { action: "start", command: LONG_COMMAND }, undefined, undefined, ctx)),
		);

		const runningLog = findJob(running)?.logPath ?? "";

		utimesSync(runningLog, eightDaysAgo, eightDaysAgo);
		idOf(text(await tool.execute("c2", { action: "start", command: "true" }, undefined, undefined, ctx)));
		await exitMessage(recorder);
		assert.equal(existsSync(oldLog), false, "the old log of another session is gone");
		assert.equal(existsSync(runningLog), true, "a running job's log stays, however old");
	});
});
