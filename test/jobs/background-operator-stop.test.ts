import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { Type } from "typebox";
import { Value } from "typebox/value";
import { adoptJob } from "../../src/jobs/adopted-jobs.ts";
import {
	admitJob,
	type BackgroundJob,
	findJob,
	type JobEntry,
	stopJob,
	subscribeJobs,
} from "../../src/jobs/background-jobs.ts";
import { JobsOverlay } from "../../src/jobs/overlay/jobs-overlay.ts";
import { ownJobs } from "../../src/jobs/overlay/jobs-source.ts";
import { FixtureTui, usePrivateAgentDir } from "../support/index.ts";
import { stripAnsi } from "../support/overlay-harness.ts";
import { registerBackgroundCommandTool } from "../../src/jobs/command/background-command.ts";
import { registerSessionBash } from "../../src/jobs/command/session-bash.ts";
import { exitWakesAgent } from "../../src/jobs/command/background-exit-report.ts";
import { EXEC_COMMAND_TOOL_NAME } from "../../src/tools/tool-names.ts";
import { afterEach, assert, createTestDir, describe, it, writeExecutable } from "../support/index.ts";
import { eventually, jobsReach, LONG_COMMAND } from "../support/job-waits.ts";
import { endStartedJobs } from "../support/started-processes.ts";
import { extensionContext, recordingUi, runStartEvent, toolContext } from "../support/extension-context.ts";
import { ExtensionRecorder } from "../support/extension-recorder.ts";
import { callableTools, piExecuteTool } from "../support/pi-execute-tool.ts";
import { rendererTheme } from "../support/theme.ts";

usePrivateAgentDir();

const OUTCOME = Type.Object({ display: Type.Object({ outcome: Type.String() }) });

function said(entry: { message: { content: unknown } } | undefined) {
	const content: unknown = entry?.message.content;

	return String(content);
}

function registeredTool() {
	const recorder = new ExtensionRecorder();
	const cwd = createTestDir();

	process.env.PI_SUBAGENT_CACHE_DIR = join(cwd, "artifact-root");
	recorder.builtinToolNames.add("bash");
	recorder.setActiveTools(["bash"]);
	registerBackgroundCommandTool(recorder.api, () => true, registerSessionBash(recorder.api));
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

	const tool = recorder.tools.get(EXEC_COMMAND_TOOL_NAME);

	assert.ok(tool, "the tool is registered");

	const start = async (command: string, timeout?: number) => {
		caller = `call-${command.length}`;

		const result = await tool.execute(
			caller,
			{ action: "start", title: "Dev server", command, timeout },
			undefined,
			undefined,
			ctx,
		);

		const match = /Started job (j-[0-9a-f]{4})/.exec(
			result.content.map((block) => ("text" in block ? block.text : "")).join("\n"),
		);

		assert.ok(match);

		return match[1];
	};

	const exits = () => recorder.sentMessages.filter((entry) => entry.message.customType === "background_command_exit");

	return { cwd, start, exits };
}

function stubborn(name: string) {
	return `trap '' TERM; touch ${name}; while true; do sleep 0.1; done`;
}

void describe("a background job stopped by the operator", () => {
	afterEach(async () => {
		await endStartedJobs();
	});

	void it("tells the agent who stopped it and its note, quoted and closed with a period apart from the fixed sentence, and wakes it", async () => {
		const { start, exits } = registeredTool();
		const id = await start(LONG_COMMAND);

		stopJob(id, { by: "operator", note: "port clash with staging", wake: true });
		await jobsReach(() => exits().length === 1);
		const [sent] = exits();

		assert.ok(sent);
		assert.deepEqual(sent.options, { deliverAs: "steer", triggerTurn: true });
		assert.match(
			said(sent),
			new RegExp(
				`^Background job ${id} \\(Dev server\\) was stopped by the operator after \\d+s: ${LONG_COMMAND}\\. Operator's note: "port clash with staging"\\. Do not restart it unless asked\\.`,
			),
		);
		assert.ok(Value.Check(OUTCOME, sent.message.details));
		assert.match(sent.message.details.display.outcome, /^stopped by you after /);
	});

	void it("escapes direction controls and line separators in the operator's note before it goes into the exit message", async () => {
		const { start, exits } = registeredTool();
		const id = await start(LONG_COMMAND);

		stopJob(id, { by: "operator", note: "port\u202e clash\u2028here", wake: true });
		await jobsReach(() => exits().length === 1);

		assert.match(said(exits()[0]), /Operator's note: "port\\u202e clash\\u2028here"\./);
	});

	void it("does not start a turn when the operator chose not to wake the agent", async () => {
		const { start, exits } = registeredTool();
		const id = await start(LONG_COMMAND);

		stopJob(id, { by: "operator", wake: false });
		await jobsReach(() => exits().length === 1);
		const [sent] = exits();

		assert.ok(sent);
		assert.deepEqual(sent.options, { deliverAs: "steer", triggerTurn: false });
		assert.doesNotMatch(said(sent), /Operator's note/);
	});

	void it("leaves an agent's stop and a time limit as they were when the operator stops too late: only the winning stop sets the reason and the wake", async () => {
		const { cwd, start, exits } = registeredTool();
		const byAgent = await start(stubborn("by-agent"));

		await eventually(() => existsSync(join(cwd, "by-agent")), "the TERM-proof job");
		const timed = await start(stubborn("timed"), 1);

		stopJob(byAgent);
		await jobsReach(() => findJob(timed)?.stopRequested === "timed-out");
		assert.equal(findJob(byAgent)?.stopRequested, "stopped", "the agent's stop is in progress");
		assert.equal(findJob(byAgent)?.state, "running", "SIGKILL comes after the grace");

		for (const id of [byAgent, timed]) {
			stopJob(id, { by: "operator", note: "late", wake: false });
			assert.equal(findJob(id)?.operatorStop, undefined, `${id}: the losing stop sets no reason`);
		}

		await jobsReach(() => exits().length === 2);

		for (const sent of exits()) {
			assert.deepEqual(sent.options, { deliverAs: "steer", triggerTurn: true });
			assert.doesNotMatch(said(sent), /operator/);
		}
	});

	void it("tells the registry's observers when another stop wins, so a mounted stop sheet stops asking for a note", async () => {
		const { start } = registeredTool();
		const id = await start("trap '' TERM; while true; do sleep 0.1; done", 1);
		const tui = new FixtureTui(60, 40);

		const overlay = new JobsOverlay(
			{
				own: ownJobs,
				members: () => [],
				log: () => ({ kind: "lines", lines: [], ends: [], from: 0, size: 0, earlier: false }),
				stop: () => "stopping",
				send: async () => ({ kind: "error", text: "unused" }),
				move: async () => ({ kind: "error", text: "unused" }),
				subscribe: (signals) => subscribeJobs(signals.jobs),
				now: () => Date.now(),
			},
			{
				tui,
				theme: rendererTheme(),
				highlight: (code) => code.split("\n"),
				schedule: { every: () => () => {}, after: () => () => {} },
				done: () => {},
			},
		);

		const frame = () => overlay.render(60).map(stripAnsi).join("\n");

		overlay.handleInput("k");
		assert.match(frame(), /note for the agent/);
		await jobsReach(() => findJob(id)?.stopRequested === "timed-out");
		assert.doesNotMatch(frame(), /note for the agent/, "the sheet closed when the time limit won");
		assert.match(frame(), /already stopping/);
		overlay.close();

		const dir = createTestDir();

		const adopted = adoptJob({
			command: "sleep 30",
			cwd: dir,
			logPathFor: (jobId) => join(dir, `${jobId}.log`),
			abort: () => {},
			onEnd: () => {},
		});

		const seen: Array<boolean | undefined> = [];

		const unsubscribe = subscribeJobs(() =>
			seen.push(ownJobs().find((listed) => listed.id === adopted.job.id)?.stopping),
		);

		adopted.stop("timed-out");
		unsubscribe();
		adopted.settle({ exitCode: null });
		assert.deepEqual(seen, [true], "the adopted job's winning stop is published once, as stopping");
	});

	void it("ends a job through a replaced bash that the agent stopped without waking it, and wakes for one its time limit stopped", () => {
		const dir = createTestDir();
		const ends: BackgroundJob[] = [];

		const adopt = () =>
			adoptJob({
				command: "sleep 30",
				cwd: dir,
				logPathFor: (id) => join(dir, `${id}.log`),
				abort: () => {},
				onEnd: (job) => ends.push({ ...job }),
			});

		const byAgent = adopt();
		const timed = adopt();

		stopJob(byAgent.job.id, { by: "agent" });
		timed.stop("timed-out");
		stopJob(timed.job.id, { by: "agent" });
		byAgent.settle({ exitCode: null });
		timed.settle({ exitCode: null });

		assert.deepEqual(
			ends.map((job) => [job.state, exitWakesAgent(job)]),
			[
				["stopped", false],
				["timed-out", true],
			],
		);
	});

	void it("stops a job kept across /reload from a build before the agent's quiet stop as a plain stop", () => {
		const stops: unknown[][] = [];

		const job: BackgroundJob = {
			id: "j-0e1e",
			command: "sleep 30",
			cwd: createTestDir(),
			logPath: "/tmp/j-0e1e.log",
			startedAt: Date.now(),
			state: "running",
			logCuts: 0,
		};

		admitJob({
			job,
			ended: new Promise(() => {}),
			stop: (...args: unknown[]) => {
				stops.push(args);
			},
			honorsOperatorStop: true,
			shellExited: false,
			stopWatch: () => {},
			processTools: () => Promise.reject(new Error("unused")),
			forgetRecord: () => {},
		});
		stopJob(job.id, { by: "agent" });
		job.state = "stopped";

		assert.deepEqual(stops, [["stopped"]], "the earlier build's stop gets the state alone");
	});

	void it("stops a job kept across /reload from an earlier build as a plain stop, with no operator reason its reporter cannot honor", () => {
		const stops: unknown[][] = [];

		const job: BackgroundJob = {
			id: "j-0e1d",
			command: "sleep 30",
			cwd: createTestDir(),
			logPath: "/tmp/j-0e1d.log",
			startedAt: Date.now(),
			state: "running",
			logCuts: 0,
		};

		const legacy: JobEntry = {
			job,
			ended: new Promise(() => {}),
			stop: (...args: unknown[]) => {
				stops.push(args);
			},
			shellExited: false,
			stopWatch: () => {},
			processTools: () => Promise.reject(new Error("unused")),
			forgetRecord: () => {},
		};

		admitJob(legacy);
		stopJob(job.id, { by: "operator", wake: false, note: "no" });
		job.state = "stopped";

		assert.deepEqual(stops, [["stopped"]], "the earlier build's stop gets the state alone, no operator reason");
		assert.equal(job.operatorStop, undefined);
	});

	void it("reports the shell's real exit, then the operator's stop of what it left running as a second event", async () => {
		const { start, exits, cwd } = registeredTool();
		const bin = createTestDir();
		const realPs = spawnSync("sh", ["-c", "command -v ps"], { encoding: "utf8" }).stdout.trim();

		const listing = join(bin, "listing");

		writeExecutable(
			bin,
			"ps",
			`#!/bin/sh\n[ "$1" = -A ] || exec ${realPs} "$@"\nuntil [ -e '${listing}' ]; do sleep 0.01; done\nexec cat '${listing}'\n`,
		);
		process.env.PATH = `${bin}:${process.env.PATH ?? ""}`;
		const id = await start(`${LONG_COMMAND} & echo $! > sleeper.pid; exit 0`);

		await eventually(() => existsSync(join(cwd, "sleeper.pid")), "the leftover's pid");
		const sleeper = Number(readFileSync(join(cwd, "sleeper.pid"), "utf8").trim());

		try {
			await eventually(() => findJob(id)?.exitCode === 0, "the shell's exit");
			assert.equal(findJob(id)?.state, "running", "the exit scan is in progress");
			stopJob(id, { by: "operator", note: "enough", wake: false });
			writeFileSync(`${listing}.new`, `${sleeper} ${findJob(id)?.pid} 00:01 S\n`);
			renameSync(`${listing}.new`, listing);
			await eventually(() => exits().length === 2, "the exit and the cleanup");
			const [exit, cleanup] = exits();

			assert.equal(findJob(id)?.state, "exited");
			assert.match(said(exit), new RegExp(`^Background job ${id} \\(Dev server\\) exited 0 after `));
			assert.match(said(exit), /Operator's note: "enough"\. Do not restart it unless asked\./);
			assert.doesNotMatch(said(exit), /stopping this job/, "no advice to stop what the operator is stopping");
			assert.match(
				said(cleanup),
				new RegExp(
					`^Background job ${id} \\(Dev server\\): the operator asked to stop the 1 process it left running \\(pid ${sleeper}\\): SIGTERM sent, SIGKILL after 2 s\\.$`,
				),
			);
			assert.deepEqual(exit?.options, { deliverAs: "steer", triggerTurn: false });
			assert.deepEqual(cleanup?.options, { deliverAs: "steer", triggerTurn: false });
			assert.ok(Value.Check(OUTCOME, cleanup?.message.details));
			assert.match(cleanup.message.details.display.outcome, /^stopped by you: 1 process it left running/);
		} finally {
			spawnSync("kill", ["-KILL", String(sleeper)]);
		}
	});
});
