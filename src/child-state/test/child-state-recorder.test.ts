import type {
	AgentEndEvent,
	MessageEndEvent,
	MessageStartEvent,
	MessageUpdateEvent,
	SessionShutdownEvent,
	SessionStartEvent,
	ToolExecutionEndEvent,
	ToolExecutionStartEvent,
	ToolExecutionUpdateEvent,
} from "@earendil-works/pi-coding-agent";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import type { AssistantMessage } from "@earendil-works/pi-ai";
import { existsSync, mkdirSync, readFileSync, rmdirSync, statSync } from "node:fs";
import { type ChildStateSnapshot, readChildStateSidecar } from "../child-state-sidecar.ts";
import { PI_SUBAGENT_DISABLE_OBSERVATION } from "../../launch-contract/child-launch-env.ts";
import type { JsonObject } from "../../session/session-json.ts";
import { installChildStateRecorder } from "../child-state-recorder.ts";
import { RECORDED_SESSION_WORK } from "../../jobs/recorded-session-work.ts";
import { activeBranchLines, readHistoryIndex } from "../../observe/history/session-history-index.ts";
import { afterEach, assert, createTestDir, describe, it, join, writeFileSync } from "../../../test/support/index.ts";
import { extensionContext } from "../../../test/support/extension-context.ts";
import { ExtensionRecorder } from "../../../test/support/extension-recorder.ts";
import { subagentDoneExtension } from "../../../test/support/project.ts";
import { assistantMessage } from "../../../test/support/agent-loop-messages.ts";
import {
	sessionBeforeCompactEvent,
	sessionCompactEvent,
	turnStartEvent,
} from "../../../test/support/extension-events.ts";
import { recordChildState } from "../../../test/support/recorded-child-state.ts";

const CHILD_ENV = ["PI_SUBAGENT_SESSION", PI_SUBAGENT_DISABLE_OBSERVATION] as const;

const savedEnv = new Map(CHILD_ENV.map((name) => [name, process.env[name]]));

const T0 = 1_800_000_000_000;

function sessionStart(reason: SessionStartEvent["reason"] = "startup") {
	return { type: "session_start", reason } satisfies SessionStartEvent;
}

function sessionShutdown(reason: SessionShutdownEvent["reason"] = "quit") {
	return { type: "session_shutdown", reason } satisfies SessionShutdownEvent;
}

function toolStart(toolCallId: string, toolName: string, args: JsonObject, parentToolCallId?: string) {
	const event: ToolExecutionStartEvent = { type: "tool_execution_start", toolCallId, toolName, args };

	if (parentToolCallId !== undefined) event.parentToolCallId = parentToolCallId;

	return event satisfies ToolExecutionStartEvent;
}

function toolEnd(toolCallId: string, toolName: string, text: string, isError = false, parentToolCallId?: string) {
	const event: ToolExecutionEndEvent = {
		type: "tool_execution_end",
		toolCallId,
		toolName,
		result: { content: [{ type: "text", text }], details: {} },
		isError,
		durationMs: 1200,
	};

	if (parentToolCallId !== undefined) event.parentToolCallId = parentToolCallId;

	return event satisfies ToolExecutionEndEvent;
}

function update(text: string) {
	return {
		type: "tool_execution_update",
		toolCallId: "call-1",
		toolName: "bash",
		args: { command: "npm test" },
		partialResult: { content: text === "" ? [] : [{ type: "text", text }], details: undefined },
	} satisfies ToolExecutionUpdateEvent;
}

function reply(content: AssistantMessage["content"], stopReason: AssistantMessage["stopReason"] = "stop") {
	return {
		...assistantMessage(stopReason, stopReason === "error" ? "provider overloaded" : undefined),
		content,
	} satisfies AssistantMessage;
}

function messageStart(message: AssistantMessage) {
	return { type: "message_start", message } satisfies MessageStartEvent;
}

function messageUpdate(message: AssistantMessage) {
	return {
		type: "message_update",
		message,
		assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: "x", partial: message },
	} satisfies MessageUpdateEvent;
}

function messageEnd(message: AssistantMessage) {
	return { type: "message_end", message } satisfies MessageEndEvent;
}

function agentEnd() {
	return { type: "agent_end", messages: [] } satisfies AgentEndEvent;
}

function childSessionFile() {
	const sessionFile = join(createTestDir(), "child.jsonl");
	writeFileSync(sessionFile, "");

	return sessionFile;
}

function install(sessionFile: string) {
	const recorder = new ExtensionRecorder();
	recordChildState(recorder.api, sessionFile);

	return recorder;
}

function readState(sessionFile: string) {
	const read = readChildStateSidecar(sessionFile);
	assert.equal(read.kind, "ok", `state file readable: ${JSON.stringify(read)}`);

	if (read.kind !== "ok") throw new Error("unreachable");

	return read.state satisfies ChildStateSnapshot;
}

const PAST_THE_WRITE_INTERVAL_MS = 1000;

function activeTimeouts() {
	return process.getActiveResourcesInfo().filter((resource) => resource === "Timeout").length;
}

void describe("child state file for observation", () => {
	afterEach(() => {
		for (const [name, value] of savedEnv) {
			if (value === undefined) delete process.env[name];
			else process.env[name] = value;
		}
	});

	void it("starts a generation at session start with the pid, thinking level and transcript flag", (t) => {
		t.mock.timers.enable({ apis: ["Date"], now: T0 });
		const sessionFile = childSessionFile();
		const recorder = install(sessionFile);

		recorder.emit(sessionStart(), extensionContext());
		const state = readState(sessionFile);

		assert.equal(state.pid, process.pid);
		assert.equal(state.state, "starting");
		assert.equal(state.since, T0);
		assert.equal(state.thinkingLevel, "off");
		assert.equal(state.transcript, false, "an in-memory session manager has no session file: no transcript");
		assert.deepEqual(state.runningTools, []);
		assert.equal((statSync(`${sessionFile}.state`).mode & 0o777).toString(8), "600", "tool arguments can hold secrets");
	});

	void it("lists running tool calls with start times, nested calls included, and counts them", (t) => {
		t.mock.timers.enable({ apis: ["Date"], now: T0 });
		const sessionFile = childSessionFile();
		const recorder = install(sessionFile);
		const ctx = extensionContext();

		recorder.emit(sessionStart(), ctx);
		t.mock.timers.tick(1000);
		recorder.emit(toolStart("call-1", "codemode", { code: "await tools.bash({command: 'npm test'})" }), ctx);
		t.mock.timers.tick(1000);
		recorder.emit(toolStart("call-1/1", "bash", { command: "npm test" }, "call-1"), ctx);
		const state = readState(sessionFile);

		assert.equal(state.state, "tools");
		assert.deepEqual(
			state.runningTools.map((tool) => [tool.id, tool.name, tool.startedAt, tool.parentId]),
			[
				["call-1", "codemode", T0 + 1000, undefined],
				["call-1/1", "bash", T0 + 2000, "call-1"],
			],
		);
		assert.equal(state.runningTools[1].args, '{"command":"npm test"}');
		assert.equal(state.toolCalls, 2);
		assert.equal(state.nestedToolCalls, 1);
		assert.equal(state.lastActivityAt, T0 + 2000);
	});

	void it("does not count the calls a pi-subagents tool runs itself, at the top level or inside a script (live status finding 2)", (t) => {
		t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: T0 });
		const sessionFile = childSessionFile();
		const recorder = install(sessionFile);
		const ctx = extensionContext();

		recorder.emit(sessionStart(), ctx);
		recorder.emit(toolStart("call-1", "exec_command", { action: "start", command: "npm test" }), ctx);
		recorder.emit(toolStart("call-1/1", "bash", { command: "npm test" }, "call-1"), ctx);
		recorder.emit(toolStart("call-2", "codemode", { code: "await tools.exec_command({})" }), ctx);
		recorder.emit(toolStart("call-2/1", "exec_command", { action: "start", command: "ls" }, "call-2"), ctx);
		recorder.emit(toolStart("call-2/1/1", "bash", { command: "ls" }, "call-2/1"), ctx);
		recorder.emit(toolStart("call-2/2", "read", { path: "x" }, "call-2"), ctx);
		t.mock.timers.tick(PAST_THE_WRITE_INTERVAL_MS);
		const state = readState(sessionFile);

		assert.equal(state.toolCalls, 4, "exec_command, codemode, and the script's exec_command and read");
		assert.equal(state.nestedToolCalls, 2, "the script's two calls");
	});

	void it("keeps a running call's raw arguments up to 2 KB, cut with a marker beyond (plan 3.6)", (t) => {
		t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: T0 });
		const sessionFile = childSessionFile();
		const recorder = install(sessionFile);
		const ctx = extensionContext();
		const script = `printf 'a  b'\n${"x".repeat(3000)}`;

		recorder.emit(sessionStart(), ctx);
		t.mock.timers.tick(1000);
		recorder.emit(toolStart("call-1", "bash", { command: "echo  'two  spaces'\nls" }), ctx);
		recorder.emit(toolStart("call-2", "codemode", { code: script }), ctx);
		recorder.emit(toolStart("call-2/1", "bash", { command: script }, "call-2"), ctx);
		t.mock.timers.tick(1000);
		const [short, long, nested] = readState(sessionFile).runningTools;

		assert.equal(short.args, JSON.stringify({ command: "echo  'two  spaces'\nls" }), "raw, not collapsed");
		assert.equal(Buffer.byteLength(long.args), 2048);
		assert.ok(long.args.endsWith("…"), "a cut argument ends with a marker");
		assert.ok(long.args.startsWith(JSON.stringify({ code: script }).slice(0, 2000)));
		assert.equal(Buffer.byteLength(nested.args), 2048, "nested calls keep 2 KB too");
	});

	void it("keeps the last 2 KB of a running call's output from tool updates and when it last printed (plan 3.6)", (t) => {
		t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: T0 });
		const sessionFile = childSessionFile();
		const recorder = install(sessionFile);
		const ctx = extensionContext();

		recorder.emit(sessionStart(), ctx);
		t.mock.timers.tick(1000);
		recorder.emit(toolStart("call-1", "bash", { command: "npm test" }), ctx);
		recorder.emit(update(""), ctx);
		t.mock.timers.tick(1000);
		let [tool] = readState(sessionFile).runningTools;
		assert.equal(tool.output, undefined, "an empty update is no output");
		assert.equal(tool.outputAt, undefined);

		recorder.emit(update("ok 1\n"), ctx);
		t.mock.timers.tick(1000);
		recorder.emit(update(`ok 1\n${"y".repeat(3000)}\nok 2\n`), ctx);
		t.mock.timers.tick(1000);
		[tool] = readState(sessionFile).runningTools;

		assert.equal(Buffer.byteLength(tool.output ?? ""), 2048);
		assert.ok(tool.output?.endsWith("\nok 2\n"), "the tail is kept");
		assert.ok(tool.output?.startsWith("…"), "a cut tail starts with a marker");
		assert.equal(tool.outputAt, T0 + 3000);
	});

	void it("counts every output update as output, also one whose last 2 KB look the same as before (plan 3.6)", (t) => {
		t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: T0 });
		const sessionFile = childSessionFile();
		const recorder = install(sessionFile);
		const ctx = extensionContext();

		recorder.emit(sessionStart(), ctx);
		recorder.emit(toolStart("call-1", "bash", { command: "yes x" }), ctx);
		recorder.emit(update("x".repeat(4096)), ctx);
		t.mock.timers.tick(1000);
		assert.equal(readState(sessionFile).runningTools[0].outputAt, T0);

		recorder.emit(update("x".repeat(8192)), ctx);
		t.mock.timers.tick(1000);
		assert.equal(readState(sessionFile).runningTools[0].outputAt, T0 + 1000, "the command printed 4 KB more");
	});

	void it("ignores a late tool end for a call it already cleared, as after the next agent_start (plan 3.6)", (t) => {
		t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: T0 });
		const sessionFile = childSessionFile();
		const recorder = install(sessionFile);
		const ctx = extensionContext();

		recorder.emit(sessionStart(), ctx);
		recorder.emit({ type: "agent_start" }, ctx);

		for (const n of [1, 2, 3]) {
			recorder.emit(toolStart(`call-${n}`, "read", { path: "same" }), ctx);
			recorder.emit(toolEnd(`call-${n}`, "read", "same"), ctx);
		}

		recorder.emit(toolStart("call-4", "codemode", { code: "x" }), ctx);
		recorder.emit(toolStart("call-4/1", "bash", { command: "sleep" }, "call-4"), ctx);
		recorder.emit(agentEnd(), ctx);
		recorder.emit({ type: "agent_start" }, ctx);
		recorder.emit(toolStart("call-5", "bash", { command: "npm test" }), ctx);
		t.mock.timers.tick(1000);
		const before = readState(sessionFile);

		recorder.emit(toolEnd("call-4/1", "bash", "aborted", true, "call-4"), ctx);
		recorder.emit(toolEnd("call-4", "codemode", "aborted", true), ctx);
		t.mock.timers.tick(1000);
		const after = readState(sessionFile);

		assert.deepEqual(after.recentToolCalls, before.recentToolCalls);
		assert.deepEqual(after.lastError, before.lastError);
		assert.deepEqual(after.callStreak, before.callStreak, "a late end does not end a run of identical calls");
		assert.deepEqual(
			after.runningTools.map((tool) => tool.id),
			["call-5"],
		);
	});

	void it("moves finished calls to the recent list, keeps the last three, and records a failing call", (t) => {
		t.mock.timers.enable({ apis: ["Date"], now: T0 });
		const sessionFile = childSessionFile();
		const recorder = install(sessionFile);
		const ctx = extensionContext();

		recorder.emit(sessionStart(), ctx);

		for (const [index, name] of ["read", "grep", "bash", "edit"].entries()) {
			t.mock.timers.tick(1000);
			recorder.emit(toolStart(`call-${index}`, name, { path: `f${index}` }), ctx);
			t.mock.timers.tick(1000);
			recorder.emit(toolEnd(`call-${index}`, name, name === "edit" ? "oldText not found" : "ok", name === "edit"), ctx);
		}

		const state = readState(sessionFile);

		assert.deepEqual(state.runningTools, []);
		assert.deepEqual(
			state.recentToolCalls.map((call) => [call.name, call.isError, call.nested]),
			[
				["grep", false, false],
				["bash", false, false],
				["edit", true, false],
			],
		);
		assert.deepEqual(state.lastError, { source: "edit", message: "oldText not found", at: T0 + 8000 });
	});

	void it("shows a long streaming reply as streaming, and records the reply's text lines without thinking", (t) => {
		t.mock.timers.enable({ apis: ["Date"], now: T0 });
		const sessionFile = childSessionFile();
		const recorder = install(sessionFile);

		const ctx = extensionContext({
			getContextUsage: () => ({ tokens: 50_000, contextWindow: 200_000, percent: 25 }),
		});

		const partial = reply([{ type: "text", text: "Working" }]);

		recorder.emit(sessionStart(), ctx);
		t.mock.timers.tick(1000);
		recorder.emit(turnStartEvent(0), ctx);
		t.mock.timers.tick(1000);
		recorder.emit(messageStart(partial), ctx);
		t.mock.timers.tick(30_000);
		recorder.emit(messageUpdate(partial), ctx);
		let state = readState(sessionFile);

		assert.equal(state.state, "streaming");
		assert.equal(state.since, T0 + 2000, "the reply streams since its start");
		assert.equal(state.lastActivityAt, T0 + 32_000);
		assert.equal(state.turns, 1);

		t.mock.timers.tick(1000);
		recorder.emit(
			messageEnd(
				reply([
					{ type: "text", text: "line 1\n\nline 2\nline 3\nline 4\nline 5\nline 6" },
					{ type: "thinking", thinking: "SECRET PLAN" },
				]),
			),
			ctx,
		);
		t.mock.timers.tick(1000);
		recorder.emit(agentEnd(), ctx);
		state = readState(sessionFile);

		assert.equal(state.state, "idle");
		assert.deepEqual(state.outputLines, ["line 2", "line 3", "line 4", "line 5", "line 6"]);
		assert.deepEqual(state.context, { tokens: 50_000, window: 200_000, percent: 25 });
		assert.ok(!readFileSync(`${sessionFile}.state`, "utf8").includes("SECRET PLAN"), "thinking never reaches the file");
	});

	void it("records a model reply that ended with an error as the last failure", (t) => {
		t.mock.timers.enable({ apis: ["Date"], now: T0 });
		const sessionFile = childSessionFile();
		const recorder = install(sessionFile);
		const ctx = extensionContext();

		recorder.emit(sessionStart(), ctx);
		t.mock.timers.tick(1000);
		recorder.emit(messageEnd(reply([], "error")), ctx);

		assert.deepEqual(readState(sessionFile).lastError, {
			source: "model",
			message: "provider overloaded",
			at: T0 + 1000,
		});
	});

	void it("shows a compaction while it runs and returns to the run afterwards", (t) => {
		t.mock.timers.enable({ apis: ["Date"], now: T0 });
		const sessionFile = childSessionFile();
		const recorder = install(sessionFile);
		const ctx = extensionContext();

		recorder.emit(sessionStart(), ctx);
		t.mock.timers.tick(1000);
		recorder.emit({ type: "agent_start" }, ctx);
		t.mock.timers.tick(1000);
		recorder.emit(sessionBeforeCompactEvent(new AbortController().signal), ctx);
		assert.equal(readState(sessionFile).state, "compacting");

		t.mock.timers.tick(1000);
		recorder.emit(sessionCompactEvent(), ctx);
		assert.equal(readState(sessionFile).state, "waiting-model", "the overflow retry continues the run");
	});

	void it("records an operator branch move that the session file cannot show yet", (t) => {
		t.mock.timers.enable({ apis: ["Date"], now: T0 });
		const sessionFile = childSessionFile();
		const recorder = install(sessionFile);
		const ctx = extensionContext();

		recorder.emit(sessionStart(), ctx);
		t.mock.timers.tick(1000);
		recorder.emit({ type: "session_tree", newLeafId: "entry-3", oldLeafId: "entry-9" }, ctx);

		assert.deepEqual(readState(sessionFile).branchMove, { leafId: "entry-3", at: T0 + 1000 });
	});

	void it("keeps the operator's branch selection across a reload before any new entry", (t) => {
		t.mock.timers.enable({ apis: ["Date"], now: T0 });
		const dir = createTestDir();
		const manager = SessionManager.create(dir, dir);
		manager.appendMessage({ role: "user", content: "keep this", timestamp: T0 });
		const keptReply = manager.appendMessage(reply([{ type: "text", text: "kept reply" }]));
		manager.appendMessage({ role: "user", content: "abandon this", timestamp: T0 });
		manager.appendMessage(reply([{ type: "text", text: "abandoned reply" }]));
		const sessionFile = manager.getSessionFile();

		if (sessionFile === undefined) throw new Error("the session manager must persist to a file");
		const ctx = extensionContext({ sessionManager: manager });

		const stepTexts = () => {
			const history = readHistoryIndex(sessionFile);

			if (history.kind !== "ok") return history.kind;
			const active = activeBranchLines(history.index, readState(sessionFile).branchMove);

			return history.index.entries
				.filter((entry) => active.has(entry.line))
				.map((entry) => entry.label)
				.join("\n");
		};

		const first = install(sessionFile);
		first.emit(sessionStart(), ctx);
		assert.equal(readState(sessionFile).branchMove, undefined, "the leaf is the last entry: no move to record");
		t.mock.timers.tick(1000);
		manager.branch(keptReply);
		first.emit({ type: "session_tree", newLeafId: keptReply, oldLeafId: null }, ctx);
		assert.doesNotMatch(stepTexts(), /abandon/);

		first.emit(sessionShutdown("reload"), ctx);
		t.mock.timers.tick(1000);
		install(sessionFile).emit(sessionStart("reload"), ctx);

		assert.match(stepTexts(), /kept reply/);
		assert.doesNotMatch(stepTexts(), /abandon/, "abandoned entries stay off the active branch after the reload");
	});

	void it("starts a new generation on reload and writes exited at quit", (t) => {
		t.mock.timers.enable({ apis: ["Date"], now: T0 });
		const sessionFile = childSessionFile();
		const first = install(sessionFile);
		const ctx = extensionContext();

		first.emit(sessionStart(), ctx);
		const firstGeneration = readState(sessionFile).generation;
		t.mock.timers.tick(1000);
		first.emit(toolStart("call-1", "bash", { command: "ls" }), ctx);
		first.emit(sessionShutdown("reload"), ctx);
		assert.equal(readState(sessionFile).state, "reloading");

		const second = install(sessionFile);
		second.emit(sessionStart("reload"), ctx);
		const reloaded = readState(sessionFile);

		assert.notEqual(reloaded.generation, firstGeneration);
		assert.equal(reloaded.toolCalls, 0, "counts belong to the generation");

		second.emit(sessionShutdown(), ctx);
		assert.equal(readState(sessionFile).state, "exited");
	});

	void it("holds a change inside the 500 ms write interval back until the interval has passed", (t) => {
		t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: T0 });
		const sessionFile = childSessionFile();
		const recorder = install(sessionFile);
		const ctx = extensionContext();

		recorder.emit(sessionStart(), ctx);
		recorder.emit(toolStart("call-1/1", "bash", { command: "sleep 60" }, "call-1"), ctx);
		t.mock.timers.tick(499);
		assert.equal(readState(sessionFile).state, "starting", "the change inside the interval is not written yet");
		t.mock.timers.tick(1);
		assert.equal(readState(sessionFile).state, "tools");
	});

	void it("writes a call the model makes at once, so that a process this call freezes still names it", (t) => {
		t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: T0 });
		const sessionFile = childSessionFile();
		const recorder = install(sessionFile);
		const ctx = extensionContext();

		recorder.emit(sessionStart(), ctx);
		t.mock.timers.tick(100);
		recorder.emit(toolStart("call-1", "freeze_step", {}), ctx);

		assert.deepEqual(
			readState(sessionFile).runningTools.map((tool) => tool.name),
			["freeze_step"],
		);
	});

	void it("keeps no process alive for a write it holds back", (t) => {
		t.mock.timers.enable({ apis: ["Date"], now: T0 });
		const sessionFile = childSessionFile();
		const recorder = install(sessionFile);
		const ctx = extensionContext();
		const timeoutsBefore = activeTimeouts();

		recorder.emit(sessionStart(), ctx);
		recorder.emit(toolStart("call-1/1", "bash", { command: "sleep 60" }, "call-1"), ctx);

		assert.equal(readState(sessionFile).state, "starting", "a write is held back");
		assert.equal(activeTimeouts(), timeoutsBefore);
		recorder.emit(sessionShutdown(), ctx);
	});

	void it("writes the final state at shutdown and leaves no pending write behind", (t) => {
		t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: Date.now() });
		const sessionFile = childSessionFile();
		const recorder = install(sessionFile);
		const ctx = extensionContext();

		recorder.emit(sessionStart(), ctx);
		recorder.emit(toolStart("call-1", "bash", { command: "sleep 60" }), ctx);
		recorder.emit(sessionShutdown(), ctx);
		const atShutdown = readFileSync(`${sessionFile}.state`, "utf8");

		assert.equal(readState(sessionFile).state, "exited");
		t.mock.timers.tick(PAST_THE_WRITE_INTERVAL_MS);
		assert.equal(readFileSync(`${sessionFile}.state`, "utf8"), atShutdown, "no write after shutdown");
	});

	void it("reports a state file it cannot write once, never throws into Pi's events, and records the end once the file can be written", (t) => {
		t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: T0 });
		const reported = t.mock.method(console, "error");
		const sessionFile = childSessionFile();
		const recorder = install(sessionFile);
		const ctx = extensionContext();
		const statePath = `${sessionFile}.state`;

		mkdirSync(statePath);
		recorder.emit(sessionStart(), ctx);

		for (let call = 1; call <= 3; call++) {
			t.mock.timers.tick(1000);
			recorder.emit(toolStart(`call-${call}`, "bash", { command: "ls" }), ctx);
		}

		assert.equal(reported.mock.callCount(), 1);
		rmdirSync(statePath);
		recorder.emit(sessionShutdown(), ctx);
		assert.equal(readState(sessionFile).state, "exited");
	});

	void it("writes nothing when observation is off or the child has no session path", () => {
		const sessionFile = childSessionFile();

		process.env[PI_SUBAGENT_DISABLE_OBSERVATION] = "1";
		install(sessionFile).emit(sessionStart(), extensionContext());
		delete process.env[PI_SUBAGENT_DISABLE_OBSERVATION];

		const withoutSession = new ExtensionRecorder();
		installChildStateRecorder(withoutSession.api, RECORDED_SESSION_WORK);
		withoutSession.emit(sessionStart(), extensionContext());

		assert.equal(existsSync(`${sessionFile}.state`), false);
	});

	void it("is installed by the child extension", () => {
		const sessionFile = childSessionFile();
		process.env.PI_SUBAGENT_SESSION = sessionFile;
		delete process.env[PI_SUBAGENT_DISABLE_OBSERVATION];
		const recorder = new ExtensionRecorder();
		subagentDoneExtension(recorder.api);

		recorder.emit(sessionStart(), extensionContext());

		assert.equal(readState(sessionFile).state, "starting");
	});
});
