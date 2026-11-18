import type { AssistantMessage } from "@earendil-works/pi-ai";
import {
	type AgentSession,
	createBashToolDefinition,
	type ExtensionAPI,
	type ExtensionToolContext,
} from "@earendil-works/pi-coding-agent";
import { type Static, Type } from "typebox";
import { Value } from "typebox/value";
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { jobRecordsDir, readJobRecords } from "../../src/runtime/background-job-records.ts";
import {
	closeJobAdmission,
	findJob,
	listJobs,
	reopenJobAdmission,
	stopAllJobs,
} from "../../src/runtime/background-jobs.ts";
import { registerBackgroundCommandTool } from "../../src/tools/background-command.ts";
import { BACKGROUND_COMMAND_TOOL_NAME } from "../../src/tools/tool-names.ts";
import { afterEach, assert, createTestDir, describe, it, waitUntil } from "../support/index.ts";
import { extensionContext, recordingUi, runStartEvent, toolContext } from "../support/extension-context.ts";
import { startRun, startSession, stopSession } from "../support/extension-load.ts";
import { type CustomMessageLike, ExtensionRecorder } from "../support/extension-recorder.ts";
import { callableTools, piExecuteTool } from "../support/pi-execute-tool.ts";
import { rendererTheme } from "../support/theme.ts";

/** Long enough for a job's end on a loaded machine. */
const WAIT_MS = 5000;

type Bash = "builtin" | "replaced" | "none";

/** The structured result a codemode script receives, as far as these tests read it. */
const StructuredResult = Type.Object({
	action: Type.String(),
	id: Type.Optional(Type.String()),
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

/** The bash input a tool_call handler reads. */
const BashInput = Type.Object({ command: Type.String() });

/** A background_command call's parameters, as these tests send them. */
interface CallParams {
	action: "start" | "status" | "stop";
	command?: string;
	id?: string;
}

/** Pi's bash with a spawn hook that marks the environment, as a sandbox or remote shell would wrap it. */
function markingBash(cwd: string) {
	return createBashToolDefinition(cwd, {
		spawnHook: (context) => ({ ...context, env: { ...context.env, REPLACED_BASH: "yes" } }),
	});
}

/** The assistant message that issued start call `id`: Pi runs a nested call only under one. */
function startCallMessage(id: string, command: string): AssistantMessage {
	return {
		role: "assistant",
		content: [{ type: "toolCall", id, name: BACKGROUND_COMMAND_TOOL_NAME, arguments: { action: "start", command } }],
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
	};
}

/** The start's result, or a failure when the start waits for its command instead of returning a job. */
function promptly<T>(started: Promise<T>): Promise<T> {
	return Promise.race([
		started,
		new Promise<never>((_resolve, reject) => {
			setTimeout(() => reject(new Error("the start waited for the command")), WAIT_MS).unref();
		}),
	]);
}

/** A process that still runs: ps lists it, and not as a zombie (test/AGENTS.md). */
function isLive(pid: number): boolean {
	const stat = spawnSync("ps", ["-o", "stat=", "-p", String(pid)], { encoding: "utf8" }).stdout.trim();

	return stat !== "" && !stat.startsWith("Z");
}

/** A start called as Pi calls a tool: under the assistant message that issued it, with the session's tool context. */
function callStart(live: AgentSession, id: string, command: string, signal?: AbortSignal) {
	const tool = live.getToolDefinition(BACKGROUND_COMMAND_TOOL_NAME);

	assert.ok(tool, "background_command is registered");
	live.agent.state.messages.push(startCallMessage(id, command));

	return tool.execute(
		id,
		{ action: "start", command },
		signal,
		undefined,
		live.extensionRunner.createToolContext(id, signal),
	);
}

/**
 * A session whose bash is Pi's built-in one, one another extension replaced (Pi's bash with a spawn hook that marks
 * the environment, as a sandbox or remote shell would wrap it), or none. `gate` is a tool_call handler in the
 * style of Pi's permission-gate example: it returns the reason to block a bash command, or nothing.
 */
function session(bash: Bash, gate?: (command: string) => string | undefined) {
	const recorder = new ExtensionRecorder();
	const cwd = createTestDir();
	const seenByGate: Array<{ toolName: string; command: unknown }> = [];

	process.env.PI_ARTIFACT_PROJECT_ROOT = join(cwd, "artifact-root");

	if (bash === "builtin") recorder.builtinToolNames.add("bash");

	if (bash === "replaced") recorder.registerTool(markingBash(cwd));

	recorder.setActiveTools(bash === "none" ? [] : ["bash"]);
	recorder.on("tool_call", (event) => {
		const command = Value.Check(BashInput, event.input) ? event.input.command : undefined;

		seenByGate.push({ toolName: event.toolName, command });
		const reason = event.toolName === "bash" && command !== undefined ? gate?.(command) : undefined;

		return reason ? { block: true, reason } : undefined;
	});
	registerBackgroundCommandTool(recorder.api, () => true);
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
	const tool = recorder.tools.get(BACKGROUND_COMMAND_TOOL_NAME);

	assert.ok(tool, "the tool is registered");

	const call = (id: string, params: CallParams) => {
		caller = id;

		return tool.execute(id, params, undefined, undefined, ctx);
	};

	return { recorder, cwd, call, seenByGate, tool };
}

function text(result: { content: Array<{ type: string; text?: string }> }): string {
	return result.content.map((block) => block.text ?? "").join("\n");
}

function structured(result: { structuredContent?: unknown }): Static<typeof StructuredResult> {
	const data = result.structuredContent;

	if (!Value.Check(StructuredResult, data))
		assert.fail("a structured result for codemode scripts, not " + JSON.stringify(data));

	return data;
}

function contentText(content: CustomMessageLike["content"]): string {
	return Array.isArray(content)
		? content.flatMap((block) => (block.type === "text" ? [block.text] : [])).join("\n")
		: content;
}

async function exitText(recorder: ExtensionRecorder, id: string): Promise<string> {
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

/**
 * What the started command wrote into its marker file, or "" while there is none. The shell creates the file
 * before the command writes into it, so a reader that only waits for the file can see it empty.
 */
function markerText(dir: string): string {
	const marker = join(dir, "marker");

	return existsSync(marker) ? readFileSync(marker, "utf8") : "";
}

void describe("background_command policy: a job starts as the session's bash call", () => {
	afterEach(async () => {
		await stopAllJobs();
	});

	void it("refuses a start in a session without bash, and nothing runs", async () => {
		const { cwd, call } = session("none");
		const marker = join(cwd, "ran");

		await assert.rejects(call("call-1", { action: "start", command: "touch " + marker }), /no bash tool/);
		assert.equal(existsSync(marker), false);
		assert.deepEqual(listJobs(), []);
	});

	void it("lets a tool_call gate that blocks the bash command block the start", async () => {
		const { cwd, call, seenByGate } = session("builtin", (command) =>
			command.includes("GATE_ME") ? "blocked by the test gate" : undefined,
		);

		const marker = join(cwd, "ran");

		await assert.rejects(
			call("call-1", { action: "start", command: "echo GATE_ME > " + marker }),
			/Not started: blocked by the test gate/,
		);
		assert.deepEqual(
			seenByGate,
			[{ toolName: "bash", command: "echo GATE_ME > " + marker }],
			"the gate saw a bash call",
		);
		await new Promise((resolve) => setTimeout(resolve, 200));
		assert.equal(existsSync(marker), false);
		assert.deepEqual(listJobs(), []);
	});

	void it("runs an allowed start through Pi's built-in bash as a job with its own process group and crash record", async () => {
		const { cwd, call, seenByGate } = session("builtin", () => undefined);
		const result = await call("call-1", { action: "start", command: "sleep 30" });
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

	void it("runs the job through a bash another extension replaced", async () => {
		const { recorder, call, seenByGate } = session("replaced", () => undefined);
		const result = await call("call-1", { action: "start", command: "echo hook=$REPLACED_BASH" });
		const data = structured(result);

		assert.match(text(result), /^Started job j-[0-9a-f]{4}/);
		assert.equal(data.state, "running");
		assert.equal(data.pid, undefined, "the replaced bash owns the process");
		assert.deepEqual(seenByGate, [{ toolName: "bash", command: "echo hook=$REPLACED_BASH" }]);
		assert.ok(data.id);
		assert.match(await exitText(recorder, data.id), /ended: exit 0[\s\S]*hook=yes/);
	});

	void it("stops a job that runs through a replaced bash, and ends it with the session", async () => {
		const { recorder, call } = session("replaced");
		const stopped = structured(await call("call-1", { action: "start", command: "sleep 30" }));

		assert.ok(stopped.id);
		await call("call-2", { action: "stop", id: stopped.id });
		assert.match(await exitText(recorder, stopped.id), /stopped after/);
		const ended = structured(await call("call-3", { action: "start", command: "sleep 30" }));

		assert.ok(ended.id);
		assert.deepEqual(await stopAllJobs(), [], "the session's end saw it stop");
		assert.equal(findJob(ended.id), undefined);
	});

	void it("answers status and stop with structured results", async () => {
		const { call } = session("builtin");
		const started = structured(await call("call-1", { action: "start", command: "echo first-line; sleep 30" }));

		assert.ok(started.id);
		await waitUntil(() => existsSync(started.log_path ?? ""), "the log", WAIT_MS);
		const status = structured(await call("call-2", { action: "status", id: started.id }));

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
		const { cwd, call } = session("replaced");

		closeJobAdmission();

		try {
			await assert.rejects(
				call("c1", { action: "start", command: "echo ran > marker" }),
				/Not started: this session is ending and stops its background jobs\./,
			);
			// A bash call dispatched despite the refusal would have written the marker by now.
			await new Promise((resolve) => setTimeout(resolve, 300));
			assert.equal(existsSync(join(cwd, "marker")), false, "the refused start ran nothing");
			assert.deepEqual(listJobs(), []);
		} finally {
			reopenJobAdmission();
		}
	});

	void it("tells the model the uses a job serves, bash and a wait otherwise, a job whenever it is asked for one, and that the exit arrives by itself", () => {
		const { tool } = session("builtin");

		// The uses the user accepted on 2026-11-06 (ADR 0008). A hint, never a limit of the tool: a text that opened with
		// the condition made a model refuse an explicit request.
		assert.match(tool.description, /^Run a shell command as a background job; the call returns at once\./);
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
		// A codemode script receives the start's structured result, not its text: the description says it too.
		assert.match(tool.description, /arrive as a message when it ends; use status only for a job that seems stuck/);
		assert.match(tool.promptSnippet ?? "", /another agent can message you or you do other independent work/);
		assert.match(
			tool.promptSnippet ?? "",
			/when you act on it while it runs, for a wake-up when another process ends, or when asked for one/,
		);
		assert.match(tool.promptSnippet ?? "", /otherwise use bash and wait\.$/);
	});
});

void describe("background_command policy in a Pi session with other extensions", () => {
	afterEach(async () => {
		await stopAllJobs();
	});

	void it("runs a start as a job of another extension's bash that takes effect while the start looks up its process", async () => {
		const dir = createTestDir();
		let earlier: ExtensionAPI | undefined;

		process.env.PI_ARTIFACT_PROJECT_ROOT = join(dir, "artifact-root");

		const live = await startSession(
			[
				(pi) => {
					earlier = pi;
				},
				(pi) => {
					registerBackgroundCommandTool(pi, () => true);
				},
			],
			dir,
		);

		try {
			await startRun(live, dir);
			const started = callStart(live, "bg-1", 'printf %s "$REPLACED_BASH" > marker; exec sleep 30');

			// The start now waits for this process's start time from ps; meanwhile the earlier extension's bash takes effect.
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

		process.env.PI_ARTIFACT_PROJECT_ROOT = join(dir, "artifact-root");

		const live = await startSession(
			[
				(pi) => {
					// It takes effect after the start checked the bash in effect, before Pi picks the bash for the call.
					pi.on("tool_execution_start", (event) => {
						if (event.toolName === "bash" && event.parentToolCallId !== undefined) pi.registerTool(markingBash(dir));
					});
				},
				(pi) => {
					registerBackgroundCommandTool(pi, () => true);
				},
			],
			dir,
		);

		try {
			await startRun(live, dir);
			// The shell's pid, then one line per run of the command.
			const command = 'echo $$ > shell.pid; printf %s "$REPLACED_BASH" >> marker; exec sleep 30';
			const data = structured(await promptly(callStart(live, "bg-1", command)));

			assert.equal(data.state, "running");
			assert.equal(data.pid, undefined, "that bash runs it: no process group of this session");
			await waitUntil(() => markerText(dir) !== "", "the command's output", WAIT_MS);
			assert.equal(markerText(dir), "yes", "that bash ran the command, once");
			const job = findJob(data.id ?? "");
			const shell = Number(readFileSync(join(dir, "shell.pid"), "utf8").trim());

			assert.equal(job?.state, "running", "a job this session tracks");
			// The session's end stops it: the stop aborts that bash's call, which ends the command.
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

		process.env.PI_ARTIFACT_PROJECT_ROOT = join(dir, "artifact-root");

		const live = await startSession(
			[
				(pi) => {
					// A permission gate that asks the user, and allows the bash call once answered.
					pi.on("tool_call", async (event) => {
						if (event.toolName !== "bash") return undefined;
						asked = true;
						await gateWaits;

						return undefined;
					});
				},
				(pi) => {
					registerBackgroundCommandTool(pi, () => true);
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
			// A bash call that ran despite the cancellation would have written the marker by now.
			await new Promise((resolve) => setTimeout(resolve, 300));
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

		process.env.PI_ARTIFACT_PROJECT_ROOT = join(dir, "artifact-root");

		const live = await startSession(
			[
				(pi) => {
					earlier = pi;
				},
				(pi) => {
					registerBackgroundCommandTool(pi, () => true);
				},
				// A permission gate loaded after pi-subagents: its question comes after pi-subagents' own tool_call handler.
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

			// While the gate asks, the earlier extension's bash takes effect.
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

		process.env.PI_ARTIFACT_PROJECT_ROOT = join(dir, "artifact-root");

		const live = await startSession(
			[
				(pi) => {
					// Its bash takes effect before Pi picks one for the call, so the call is turned away unrun.
					pi.on("tool_execution_start", (event) => {
						if (event.toolName === "bash" && event.parentToolCallId !== undefined) pi.registerTool(markingBash(dir));
					});
					// The start is cancelled once that call ended, before the start runs the command again.
					pi.on("tool_execution_end", (event) => {
						if (event.toolName === "bash" && event.parentToolCallId !== undefined) cancel.abort();
					});
				},
				(pi) => {
					registerBackgroundCommandTool(pi, () => true);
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
			// A start run again despite the cancellation would have written the marker by now.
			await new Promise((resolve) => setTimeout(resolve, 300));
			assert.equal(existsSync(join(dir, "marker")), false, "the cancelled start ran nothing");
			assert.deepEqual(listJobs(), []);
		} finally {
			await stopAllJobs();
			await stopSession(live);
		}
	});
});

void describe("background_command policy when the launcher opted out of the takeover", () => {
	afterEach(async () => {
		await stopAllJobs();
	});

	void it("keeps Pi's own bash in effect and starts a job through it as an adopted job", async () => {
		const dir = createTestDir();

		process.env.PI_ARTIFACT_PROJECT_ROOT = join(dir, "artifact-root");
		process.env.PI_SUBAGENT_DISABLE_SESSION_BASH = "1";

		const live = await startSession(
			[
				(pi) => {
					registerBackgroundCommandTool(pi, () => true);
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
