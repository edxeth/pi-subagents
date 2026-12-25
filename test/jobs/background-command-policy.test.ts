import type { AssistantMessage } from "@earendil-works/pi-ai";
import {
	type AgentSession,
	createBashToolDefinition,
	type ExtensionAPI,
	type ExtensionToolContext,
} from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { Value } from "typebox/value";
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { jobRecordsDir, readJobRecords } from "../../src/jobs/background-job-records.ts";
import {
	closeJobAdmission,
	findJob,
	listJobs,
	reopenJobAdmission,
	stopAllJobs,
} from "../../src/jobs/background-jobs.ts";
import { registerBackgroundCommandTool } from "../../src/jobs/command/background-command.ts";
import { registerSessionBash } from "../../src/jobs/command/session-bash.ts";
import { EXEC_COMMAND_TOOL_NAME } from "../../src/tools/tool-names.ts";
import {
	afterEach,
	assert,
	createTestDir,
	describe,
	it,
	waitUntil,
	writeExecutable,
	usePrivateAgentDir,
} from "../support/index.ts";
import { extensionContext, recordingUi, runStartEvent, toolContext } from "../support/extension-context.ts";
import { startRun, startSession, stopSession } from "../support/extension-load.ts";
import { type CustomMessageLike, ExtensionRecorder } from "../support/extension-recorder.ts";
import { callableTools, piExecuteTool } from "../support/pi-execute-tool.ts";
import { rendererTheme } from "../support/theme.ts";

usePrivateAgentDir();

const WAIT_MS = 5000;

type Bash = "builtin" | "replaced" | "none";

const StructuredResult = Type.Object({
	action: Type.String(),
	id: Type.Optional(Type.String()),
	title: Type.Optional(Type.String()),
	state: Type.Optional(Type.String()),
	pid: Type.Optional(Type.Number()),
	log_path: Type.Optional(Type.String()),
	elapsed_seconds: Type.Optional(Type.Number()),
	log_tail: Type.Optional(Type.String()),
	jobs: Type.Optional(
		Type.Array(
			Type.Object({ id: Type.String(), state: Type.String(), command: Type.String(), elapsed_seconds: Type.Number() }),
		),
	),
});

const BashInput = Type.Object({ command: Type.String() });

interface CallParams {
	action: "start" | "status" | "stop";
	title?: string;
	command?: string;
	id?: string;
}

function startArgs(command: string) {
	return { action: "start", title: "Test job", command } satisfies { action: "start"; title: string; command: string };
}

function markingBash(cwd: string, spawned: string[] = []) {
	return createBashToolDefinition(cwd, {
		spawnHook: (context) => {
			spawned.push(context.command);

			return { ...context, env: { ...context.env, REPLACED_BASH: "yes" } };
		},
	});
}

function startCallMessage(id: string, command: string) {
	return {
		role: "assistant",
		content: [
			{
				type: "toolCall",
				id,
				name: EXEC_COMMAND_TOOL_NAME,
				arguments: startArgs(command),
			},
		],
		api: "anthropic-messages",
		provider: "offline",
		model: "offline",
		usage: {
			input: 0,
			output: 0,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 0,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		stopReason: "toolUse",
		timestamp: Date.now(),
	} satisfies AssistantMessage;
}

function promptly<T>(started: Promise<T>) {
	return Promise.race([
		started,
		new Promise<never>((_resolve, reject) => {
			setTimeout(() => reject(new Error("the start waited for the command")), WAIT_MS).unref();
		}),
	]);
}

function isLive(pid: number) {
	const stat = spawnSync("ps", ["-o", "stat=", "-p", String(pid)], { encoding: "utf8" }).stdout.trim();

	return stat !== "" && !stat.startsWith("Z");
}

function callStart(live: AgentSession, id: string, command: string, signal?: AbortSignal) {
	const tool = live.getToolDefinition(EXEC_COMMAND_TOOL_NAME);

	assert.ok(tool, "exec_command is registered");
	live.agent.state.messages.push(startCallMessage(id, command));

	return tool.execute(id, startArgs(command), signal, undefined, live.extensionRunner.createToolContext(id, signal));
}

interface ShellSettings {
	shellPath?: string;
	shellCommandPrefix?: string;
}

function session(bash: Bash, gate?: (command: string) => string | undefined, shell: ShellSettings = {}) {
	const recorder = new ExtensionRecorder();
	const cwd = createTestDir();

	recorder.settingsManager.setShellPath(shell.shellPath);
	recorder.settingsManager.setShellCommandPrefix(shell.shellCommandPrefix);
	const seenByGate: Array<{ toolName: string; command: unknown }> = [];
	const spawned: string[] = [];

	process.env.PI_SUBAGENT_CACHE_DIR = join(cwd, "artifact-root");

	if (bash === "builtin") recorder.builtinToolNames.add("bash");

	if (bash === "replaced") recorder.registerTool(markingBash(cwd, spawned));

	recorder.setActiveTools(bash === "none" ? [] : ["bash"]);
	recorder.on("tool_call", (event) => {
		const command = Value.Check(BashInput, event.input) ? event.input.command : undefined;

		seenByGate.push({ toolName: event.toolName, command });
		const reason = event.toolName === "bash" && command !== undefined ? gate?.(command) : undefined;

		return reason ? { block: true, reason } : undefined;
	});
	registerBackgroundCommandTool(recorder.api, () => true, registerSessionBash(recorder.api));
	recorder.emit(
		{ type: "session_start", reason: "startup" },
		extensionContext({ cwd, ui: recordingUi({ theme: rendererTheme() }) }),
	);
	recorder.emit(runStartEvent(cwd), extensionContext({ cwd }));
	let caller = "";
	const bashTool = recorder.tools.get("bash");
	const callable = callableTools(bash === "none" || !bashTool ? [] : ["bash"]);
	let ctx: ExtensionToolContext;
	const context = () => ctx;

	ctx = toolContext({
		hasUI: false,
		cwd,
		tools: callable,
		executeTool: piExecuteTool(recorder, () => caller, context),
	});
	const tool = recorder.tools.get(EXEC_COMMAND_TOOL_NAME);

	assert.ok(tool, "the tool is registered");

	const call = (id: string, params: CallParams) => {
		caller = id;

		return tool.execute(id, params, undefined, undefined, ctx);
	};

	return { recorder, cwd, call, seenByGate, tool, spawned, sessionId: ctx.sessionManager.getSessionId() };
}

function text(result: { content: Array<{ type: string; text?: string }> }) {
	return result.content.map((block) => block.text ?? "").join("\n");
}

function structured(result: { structuredContent?: unknown }) {
	const data = result.structuredContent;

	if (!Value.Check(StructuredResult, data))
		assert.fail("a structured result for codemode scripts, not " + JSON.stringify(data));

	return data;
}

function contentText(content: CustomMessageLike["content"]) {
	return Array.isArray(content)
		? content.flatMap((block) => (block.type === "text" ? [block.text] : [])).join("\n")
		: content;
}

async function exitText(recorder: ExtensionRecorder, id: string) {
	const exit = () =>
		recorder.sentMessages.find(
			(entry) =>
				entry.message.customType === "background_command_exit" && contentText(entry.message.content).includes(id),
		);

	await waitUntil(() => exit() !== undefined, "the exit message of " + id, WAIT_MS);

	const found = exit();

	assert.ok(found);

	return contentText(found.message.content);
}

function markerText(dir: string) {
	const marker = join(dir, "marker");

	return existsSync(marker) ? readFileSync(marker, "utf8") : "";
}

void describe("exec_command policy: a job starts as the session's bash call", () => {
	afterEach(async () => {
		await stopAllJobs();
	});

	void it("refuses a start in a session without bash, and nothing runs", async () => {
		const { cwd, call } = session("none");
		const marker = join(cwd, "ran");

		await assert.rejects(call("call-1", startArgs("touch " + marker)), /no bash tool/);
		assert.equal(existsSync(marker), false);
		assert.deepEqual(listJobs(), []);
	});

	void it("lets a tool_call gate that blocks the bash command block the start", async () => {
		const { cwd, call, seenByGate } = session("builtin", (command) =>
			command.includes("GATE_ME") ? "blocked by the test gate" : undefined,
		);

		const marker = join(cwd, "ran");

		await assert.rejects(
			call("call-1", startArgs("echo GATE_ME > " + marker)),
			/Not started: blocked by the test gate/,
		);
		assert.deepEqual(
			seenByGate,
			[{ toolName: "bash", command: "echo GATE_ME > " + marker }],
			"the gate saw a bash call",
		);
		assert.equal(existsSync(marker), false);
		assert.deepEqual(listJobs(), []);
	});

	void it("runs an allowed start through Pi's built-in bash as a job with its own process group and crash record", async () => {
		const { cwd, call, seenByGate } = session("builtin", () => undefined);
		const result = await call("call-1", startArgs("sleep 30"));
		const data = structured(result);

		assert.match(text(result), /^Started job j-[0-9a-f]{4} \(pid \d+\)/);
		assert.deepEqual(seenByGate, [{ toolName: "bash", command: "sleep 30" }]);
		assert.equal(data.action, "start");
		assert.equal(data.state, "running");
		assert.ok(Number.isInteger(data.pid), "a process id");
		assert.ok(data.id && findJob(data.id)?.pid === data.pid, "a job of this process with that pid");
		assert.ok(data.log_path && existsSync(data.log_path), "its log exists");
		assert.equal(readJobRecords(jobRecordsDir(cwd)).length, 1, "a crash record for the next session's sweep");
	});

	void it("runs a job through Pi's built-in bash in the configured shell, with the shell command prefix and the session environment, and shows and records the command as written", async () => {
		const shellPath = writeExecutable(
			createTestDir(),
			"session-shell",
			'#!/bin/bash\necho "via session-shell"\nexec /bin/bash "$@"\n',
		);

		const prefixed = { shellPath, shellCommandPrefix: "PREFIXED=from-prefix" };
		const { recorder, cwd, call, sessionId } = session("builtin", () => undefined, prefixed);
		const command = `echo "$PREFIXED $PI_SESSION_ID"; until [ -e release ]; do sleep 0.01; done`;
		const id = structured(await call("call-1", startArgs(command))).id ?? "";

		assert.deepEqual(
			readJobRecords(jobRecordsDir(cwd)).map((read) => ("record" in read ? read.record.command : read.error)),
			[command],
			"the crash record",
		);
		assert.equal(structured(await call("call-2", { action: "status" })).jobs?.[0]?.command, command);
		writeFileSync(join(cwd, "release"), "");
		const said = await exitText(recorder, id);

		assert.ok(sessionId.length > 0);
		assert.ok(said.includes(`: ${command}. Whole log:\nvia session-shell\nfrom-prefix ${sessionId}`), said);
	});

	void it("runs the job through a bash another extension replaced, and names it with its title", async () => {
		const { recorder, call, seenByGate, spawned } = session("replaced", () => undefined);
		const result = await call("call-1", { action: "start", title: "Hook probe", command: "echo hook=$REPLACED_BASH" });
		assert.equal(spawned.length, 1, "the replaced bash spawned the job");
		const data = structured(result);

		assert.match(text(result), /^Started job j-[0-9a-f]{4}/);
		assert.equal(data.state, "running");
		assert.equal(data.pid, undefined, "the replaced bash owns the process");
		assert.deepEqual(seenByGate, [{ toolName: "bash", command: "echo hook=$REPLACED_BASH" }]);
		assert.ok(data.id);
		assert.match(await exitText(recorder, data.id), /exited 0[\s\S]*hook=yes/);
		assert.match(await exitText(recorder, data.id), new RegExp(`^Background job ${data.id} \\(Hook probe\\) exited 0`));
		assert.equal(data.title, "Hook probe");
	});

	void it("stops a job that runs through a replaced bash without waking the agent who asked, and ends it with the session", async () => {
		const { recorder, call } = session("replaced");
		const stopped = structured(await call("call-1", startArgs("sleep 30")));

		assert.ok(stopped.id);
		assert.equal(
			text(await call("call-2", { action: "stop", id: stopped.id })),
			`Stopping job ${stopped.id}: its bash call is aborted. No exit message will wake you unless the stop fails.`,
			"a job without its own process group is stopped through its bash call",
		);
		assert.match(await exitText(recorder, stopped.id), /stopped after/);
		assert.deepEqual(
			recorder.sentMessages.find((entry) => contentText(entry.message.content).includes(`job ${stopped.id}`))?.options,
			{ deliverAs: "steer", triggerTurn: false },
		);
		const ended = structured(await call("call-3", startArgs("sleep 30")));

		assert.ok(ended.id);
		assert.deepEqual(await stopAllJobs(), [], "the session's end saw it stop");
		assert.equal(findJob(ended.id), undefined);
	});

	void it("answers status and stop with structured results", async () => {
		const { call } = session("builtin");
		const started = structured(await call("call-1", startArgs("echo first-line; sleep 30")));

		assert.ok(started.id);
		await waitUntil(() => existsSync(started.log_path ?? ""), "the log", WAIT_MS);
		await waitUntil(() => readFileSync(started.log_path ?? "", "utf8") === "first-line\n", "the output", WAIT_MS);
		const answer = await call("call-2", { action: "status", id: started.id });
		const status = structured(answer);

		assert.ok(text(answer).endsWith("Whole log:\nfirst-line"), text(answer));
		assert.ok(Value.Check(Type.Object({ display: Type.Object({ logLines: Type.Literal(1) }) }), answer.details));

		assert.equal(status.action, "status");
		assert.equal(status.id, started.id);
		assert.equal(status.state, "running");
		assert.ok(Number.isFinite(status.elapsed_seconds));
		assert.notEqual(status.log_tail, undefined);
		const list = structured(await call("call-3", { action: "status" }));

		assert.deepEqual(
			list.jobs?.map((job) => [job.id, job.state, job.command]),
			[[started.id, "running", "echo first-line; sleep 30"]],
		);
		const stop = structured(await call("call-4", { action: "stop", id: started.id }));

		assert.equal(stop.action, "stop");
		assert.equal(stop.id, started.id);
		assert.equal(stop.state, "stopping");
	});

	void it("refuses a start through another extension's bash, and runs nothing, once the session admits no job", async () => {
		const { cwd, call, spawned } = session("replaced");

		closeJobAdmission();

		try {
			await assert.rejects(
				call("c1", startArgs("echo ran > marker")),
				/Not started: this session is ending and stops its background jobs\./,
			);
			assert.deepEqual(spawned, [], "the refused start spawned nothing");
			assert.equal(existsSync(join(cwd, "marker")), false, "the refused start ran nothing");
			assert.deepEqual(listJobs(), []);
		} finally {
			reopenJobAdmission();
		}
	});

	void it("tells the model first that a start returns at once without output and the exit arrives later by itself, then the uses a job serves, bash and a wait otherwise, and a job whenever it is asked for one", () => {
		const { tool } = session("builtin");

		assert.match(
			tool.description,
			/^Starts a shell command as a background job and returns at once: it does not wait for the command or its output and does not block your turn\./,
		);
		assert.match(
			tool.description,
			/The exit status and the end of the log arrive later by themselves as a message, so keep working or end your turn; do not poll or sleep\./,
		);
		assert.match(tool.description, /For output you need now, use bash\./);
		assert.doesNotMatch(tool.description, /stay short/, "no benefit that holds for every command");
		assert.match(
			tool.description,
			/may run over a minute while another agent can message you \(a subagent you launched that still runs, or your parent\) or while you do other independent work/,
		);
		assert.match(
			tool.description,
			/a command you act on while it runs: one that waits for your input in a GUI, or a server or watcher you probe/,
		);
		assert.match(tool.description, /a wake-up when another process ends/);
		assert.match(tool.description, /Otherwise use bash and wait, even for minutes/);
		assert.match(tool.description, /When asked for a background job, start one\./);
		assert.match(tool.description, /Use status only for a job that seems stuck/);
		assert.match(tool.description, /A start runs as this session's bash call \(its permission rules apply\)/);
		assert.match(
			tool.promptSnippet ?? "",
			/^Start a command as a background job that returns at once, without waiting for its output; its exit status and log tail arrive later as a message\./,
		);
		assert.match(tool.promptSnippet ?? "", /another agent can message you or you do other independent work/);
		assert.match(
			tool.promptSnippet ?? "",
			/when you act on it while it runs, for a wake-up when another process ends, or when asked for one/,
		);
		assert.match(tool.promptSnippet ?? "", /otherwise use bash and wait\.$/);
	});
});

void describe("exec_command policy in a Pi session with other extensions", () => {
	afterEach(async () => {
		await stopAllJobs();
	});

	void it("runs a start as a job of another extension's bash that takes effect while the start looks up its process", async () => {
		const dir = createTestDir();
		let earlier: ExtensionAPI | undefined;

		process.env.PI_SUBAGENT_CACHE_DIR = join(dir, "artifact-root");

		const live = await startSession(
			[
				(pi) => {
					earlier = pi;
				},
				(pi) => {
					registerBackgroundCommandTool(pi, () => true, registerSessionBash(pi));
				},
			],
			dir,
		);

		try {
			await startRun(live, dir);
			const started = callStart(live, "bg-1", 'printf %s "$REPLACED_BASH" > marker; exec sleep 30');

			earlier?.registerTool(markingBash(dir));

			const result = await promptly(started);

			const data = structured(result);

			assert.equal(data.state, "running");
			assert.equal(data.pid, undefined, "the earlier extension's bash runs it: no process group of this session");
			await waitUntil(() => markerText(dir) !== "", "the command's output", WAIT_MS);
			assert.equal(markerText(dir), "yes", "the earlier extension's bash ran it");
			assert.equal(findJob(data.id ?? "")?.state, "running", "a job this session can stop");
		} finally {
			await stopAllJobs();
			await stopSession(live);
		}
	});

	void it("runs a start as a job of another extension's bash that takes effect inside Pi's call pipeline", async () => {
		const dir = createTestDir();

		process.env.PI_SUBAGENT_CACHE_DIR = join(dir, "artifact-root");

		const live = await startSession(
			[
				(pi) => {
					pi.on("tool_execution_start", (event) => {
						if (event.toolName === "bash" && event.parentToolCallId !== undefined) pi.registerTool(markingBash(dir));
					});
				},
				(pi) => {
					registerBackgroundCommandTool(pi, () => true, registerSessionBash(pi));
				},
			],
			dir,
		);

		try {
			await startRun(live, dir);
			const command = 'echo $$ > shell.pid; printf %s "$REPLACED_BASH" >> marker; exec sleep 30';
			const data = structured(await promptly(callStart(live, "bg-1", command)));

			assert.equal(data.state, "running");
			assert.equal(data.pid, undefined, "that bash runs it: no process group of this session");
			await waitUntil(() => markerText(dir) !== "", "the command's output", WAIT_MS);
			assert.equal(markerText(dir), "yes", "that bash ran the command, once");
			const job = findJob(data.id ?? "");
			const shell = Number(readFileSync(join(dir, "shell.pid"), "utf8").trim());

			assert.equal(job?.state, "running", "a job this session tracks");
			await stopAllJobs();
			assert.equal(job?.state, "stopped");
			await waitUntil(() => !isLive(shell), "the command's end", WAIT_MS);
		} finally {
			await stopAllJobs();
			await stopSession(live);
		}
	});

	void it("starts nothing when the start is cancelled while a permission gate waits", async () => {
		const dir = createTestDir();
		let allow!: () => void;

		const gateWaits = new Promise<void>((resolve) => {
			allow = resolve;
		});

		let asked = false;

		process.env.PI_SUBAGENT_CACHE_DIR = join(dir, "artifact-root");

		const live = await startSession(
			[
				(pi) => {
					pi.on("tool_call", async (event) => {
						if (event.toolName !== "bash") return undefined;
						asked = true;
						await gateWaits;

						return undefined;
					});
				},
				(pi) => {
					registerBackgroundCommandTool(pi, () => true, registerSessionBash(pi));
				},
			],
			dir,
		);

		try {
			await startRun(live, dir);
			const cancel = new AbortController();
			const started = callStart(live, "bg-1", "echo ran > marker", cancel.signal);

			await waitUntil(() => asked, "the gate's question", WAIT_MS);
			cancel.abort();
			allow();
			await assert.rejects(started, /Not started/);
			assert.equal(existsSync(join(dir, "marker")), false, "the cancelled start ran nothing");
			assert.deepEqual(listJobs(), []);
		} finally {
			await stopAllJobs();
			await stopSession(live);
		}
	});

	void it("runs a start through another extension's bash that takes effect while a later permission gate waits", async () => {
		const dir = createTestDir();
		let earlier: ExtensionAPI | undefined;
		let gateEntered!: () => void;

		const gateWaits = new Promise<void>((resolve) => {
			gateEntered = resolve;
		});

		let replaced!: () => void;

		const replacementInEffect = new Promise<void>((resolve) => {
			replaced = resolve;
		});

		process.env.PI_SUBAGENT_CACHE_DIR = join(dir, "artifact-root");

		const live = await startSession(
			[
				(pi) => {
					earlier = pi;
				},
				(pi) => {
					registerBackgroundCommandTool(pi, () => true, registerSessionBash(pi));
				},
				(pi) => {
					pi.on("tool_call", async (event) => {
						if (event.toolName !== "bash") return undefined;
						gateEntered();
						await replacementInEffect;

						return undefined;
					});
				},
			],
			dir,
		);

		try {
			await startRun(live, dir);
			const started = callStart(live, "bg-1", 'printf %s "$REPLACED_BASH" >> marker; exec sleep 30');

			await gateWaits;
			earlier?.registerTool(markingBash(dir));
			replaced();
			const data = structured(await promptly(started));

			assert.equal(data.pid, undefined, "the earlier extension's bash runs it: no process group of this session");
			await waitUntil(() => markerText(dir) !== "", "the command's output", WAIT_MS);
			assert.equal(markerText(dir), "yes", "that bash ran the command, once");
			assert.equal(findJob(data.id ?? "")?.state, "running", "a job this session tracks");
		} finally {
			await stopAllJobs();
			await stopSession(live);
		}
	});

	void it("starts nothing when the start is cancelled after its call was turned away", async () => {
		const dir = createTestDir();
		const cancel = new AbortController();
		const spawned: string[] = [];

		process.env.PI_SUBAGENT_CACHE_DIR = join(dir, "artifact-root");

		const live = await startSession(
			[
				(pi) => {
					pi.on("tool_execution_start", (event) => {
						if (event.toolName === "bash" && event.parentToolCallId !== undefined)
							pi.registerTool(markingBash(dir, spawned));
					});
					pi.on("tool_execution_end", (event) => {
						if (event.toolName === "bash" && event.parentToolCallId !== undefined) cancel.abort();
					});
				},
				(pi) => {
					registerBackgroundCommandTool(pi, () => true, registerSessionBash(pi));
				},
			],
			dir,
		);

		try {
			await startRun(live, dir);
			await assert.rejects(
				callStart(live, "bg-1", "echo ran > marker", cancel.signal),
				/Not started: the call was stopped before the job started\./,
			);
			assert.deepEqual(spawned, [], "the cancelled start spawned nothing");
			assert.equal(existsSync(join(dir, "marker")), false, "the cancelled start ran nothing");
			assert.deepEqual(listJobs(), []);
		} finally {
			await stopAllJobs();
			await stopSession(live);
		}
	});
});

void describe("exec_command policy when the launcher opted out of the takeover", () => {
	afterEach(async () => {
		await stopAllJobs();
	});

	void it("keeps Pi's own bash in effect and starts a job through it as an adopted job", async () => {
		const dir = createTestDir();

		process.env.PI_SUBAGENT_CACHE_DIR = join(dir, "artifact-root");
		process.env.PI_SUBAGENT_DISABLE_SESSION_BASH = "1";

		const live = await startSession(
			[
				(pi) => {
					registerBackgroundCommandTool(pi, () => true, registerSessionBash(pi));
				},
			],
			dir,
		);

		try {
			await startRun(live, dir);
			const bash = live.getAllTools().find((tool) => tool.name === "bash");

			assert.equal(bash?.sourceInfo.source, "builtin", "Pi's own bash stays in effect");
			const data = structured(await promptly(callStart(live, "bg-1", "echo ran > marker; exec sleep 30")));

			assert.equal(data.pid, undefined, "Pi's bash runs it: no process group of this session");
			await waitUntil(() => existsSync(join(dir, "marker")), "the command's start", WAIT_MS);
			assert.equal(findJob(data.id ?? "")?.state, "running", "a job this session tracks");
		} finally {
			await stopAllJobs();
			await stopSession(live);
		}
	});
});
