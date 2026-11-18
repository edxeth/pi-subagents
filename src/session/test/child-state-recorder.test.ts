import type {
	AgentEndEvent,
	MessageEndEvent,
	MessageStartEvent,
	MessageUpdateEvent,
	SessionShutdownEvent,
	SessionStartEvent,
	ToolExecutionEndEvent,
	ToolExecutionStartEvent,
} from "@earendil-works/pi-coding-agent";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import type { AssistantMessage } from "@earendil-works/pi-ai";
import { existsSync, readFileSync, statSync } from "node:fs";
import {
	type ChildStateSnapshot,
	PI_SUBAGENT_DISABLE_OBSERVATION,
	readChildStateSidecar,
} from "../child-state-sidecar.ts";
import type { JsonObject } from "../session-json.ts";
import { installChildStateRecorder } from "../child-state-recorder.ts";
import { readSessionSteps } from "../session-steps.ts";
import {
	afterEach,
	assert,
	createTestDir,
	describe,
	it,
	join,
	waitUntil,
	writeFileSync,
} from "../../../test/support/index.ts";
import { extensionContext } from "../../../test/support/extension-context.ts";
import { ExtensionRecorder } from "../../../test/support/extension-recorder.ts";
import { subagentDoneExtension } from "../../../test/support/project.ts";
import { assistantMessage } from "../../../test/tools/agent-loop-messages.ts";
import {
	sessionBeforeCompactEvent,
	sessionCompactEvent,
	turnStartEvent,
} from "../../../test/tools/extension-events.ts";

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

function install(sessionFile: string, env: NodeJS.ProcessEnv = { PI_SUBAGENT_SESSION: sessionFile }) {
	const recorder = new ExtensionRecorder();
	installChildStateRecorder(recorder.api, env);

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
			const steps = readSessionSteps(sessionFile, {
				branchMove: readState(sessionFile).branchMove,
				runningToolIds: new Set(),
			});

			return steps.kind === "ok" ? steps.records.join("\n") : steps.kind;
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

	void it("throttles writes and flushes the latest state once the interval has passed", async () => {
		const sessionFile = childSessionFile();
		const recorder = install(sessionFile);
		const ctx = extensionContext();
		const timeoutsBefore = activeTimeouts();

		recorder.emit(sessionStart(), ctx);
		recorder.emit(toolStart("call-1", "bash", { command: "sleep 60" }), ctx);

		assert.equal(readState(sessionFile).state, "starting", "the second event inside the interval is not written yet");
		assert.equal(activeTimeouts(), timeoutsBefore, "the pending write keeps no process alive");

		await waitUntil(
			() => readState(sessionFile).state === "tools",
			"the pending write lands after the interval",
			10_000,
		);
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

	void it("writes nothing when observation is off or the child has no session path", () => {
		const sessionFile = childSessionFile();

		install(sessionFile, { PI_SUBAGENT_SESSION: sessionFile, [PI_SUBAGENT_DISABLE_OBSERVATION]: "1" }).emit(
			sessionStart(),
			extensionContext(),
		);
		install(sessionFile, {}).emit(sessionStart(), extensionContext());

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
