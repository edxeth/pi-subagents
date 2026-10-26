import type { TestContext } from "node:test";
import type {
	MessageEndEvent,
	MessageStartEvent,
	SessionStartEvent,
	ToolExecutionEndEvent,
	ToolExecutionStartEvent,
} from "@earendil-works/pi-coding-agent";
import { type ChildStateSnapshot, readChildStateSidecar } from "../../src/session/child-state-sidecar.ts";
import { installChildStateRecorder } from "../../src/session/child-state-recorder.ts";
import type { JsonObject } from "../../src/session/session-json.ts";
import {
	assert,
	createTestDir,
	describe,
	extensionContext,
	ExtensionRecorder,
	it,
	join,
	writeFileSync,
} from "../support/index.ts";

const T0 = 1_800_000_000_000;

/** Each event lands one write interval after the previous one, so each is written at once. */
const STEP_MS = 1000;

function sessionStart(reason: SessionStartEvent["reason"] = "startup"): SessionStartEvent {
	return { type: "session_start", reason };
}

function toolStart(id: string, name: string, args: JsonObject, parentId?: string): ToolExecutionStartEvent {
	const event: ToolExecutionStartEvent = { type: "tool_execution_start", toolCallId: id, toolName: name, args };

	if (parentId !== undefined) event.parentToolCallId = parentId;

	return event;
}

function toolEnd(id: string, name: string, text: string, isError: boolean, parentId?: string): ToolExecutionEndEvent {
	const event: ToolExecutionEndEvent = {
		type: "tool_execution_end",
		toolCallId: id,
		toolName: name,
		result: { content: [{ type: "text", text }], details: {} },
		isError,
		durationMs: 10,
	};

	if (parentId !== undefined) event.parentToolCallId = parentId;

	return event;
}

/** A tree message the runtime shows to the child (a nudge): a custom message, not the child's own action. */
function nudge(): [MessageStartEvent, MessageEndEvent] {
	const message = {
		role: "custom" as const,
		customType: "subagent_message",
		content: "You are looping on flaky_probe. Stop and report.",
		display: true,
		details: { letterId: "m-1" },
		timestamp: T0,
	};

	return [
		{ type: "message_start", message },
		{ type: "message_end", message },
	];
}

interface Child {
	recorder: ExtensionRecorder;
	sessionFile: string;
	/** Run one top-level call to its end, one write interval later. */
	call(name: string, args: JsonObject, result: string, isError?: boolean): void;
	state(): ChildStateSnapshot;
}

let callNumber = 0;

function startChild(t: TestContext): Child {
	t.mock.timers.enable({ apis: ["Date"], now: T0 });
	const sessionFile = join(createTestDir(), "child.jsonl");
	writeFileSync(sessionFile, "");
	const recorder = new ExtensionRecorder();
	installChildStateRecorder(recorder.api, { PI_SUBAGENT_SESSION: sessionFile });
	recorder.emit(sessionStart(), extensionContext());

	return {
		recorder,
		sessionFile,
		call(name, args, result, isError = false) {
			const id = `call-${++callNumber}`;
			t.mock.timers.tick(STEP_MS);
			recorder.emit(toolStart(id, name, args), extensionContext());
			t.mock.timers.tick(STEP_MS);
			recorder.emit(toolEnd(id, name, result, isError), extensionContext());
		},
		state() {
			const read = readChildStateSidecar(sessionFile);

			if (read.kind !== "ok") throw new Error(`state file not readable: ${JSON.stringify(read)}`);

			return read.state;
		},
	};
}

void describe("repeated-call counters in the child state file", () => {
	void it("counts the same call with the same arguments and result, and starts over on a different result", (t) => {
		const child = startChild(t);

		for (let index = 0; index < 3; index++) child.call("read", { path: "src/a.ts" }, "line 1");

		assert.deepEqual(child.state().callStreak, {
			kind: "same-result",
			name: "read",
			args: '{"path":"src/a.ts"}',
			count: 3,
		});

		child.call("read", { path: "src/a.ts" }, "line 1 changed");
		assert.equal(child.state().callStreak?.count, 1, "a different result is a different call outcome");

		child.call("read", { path: "src/b.ts" }, "line 1 changed");
		assert.equal(child.state().callStreak?.count, 1, "different arguments are a different call");
	});

	void it("counts the same call failing, whatever the error text, and a success ends the failure streak", (t) => {
		const child = startChild(t);

		for (const error of ["timeout after 1s", "timeout after 2s", "connection refused", "timeout after 1s"]) {
			child.call("flaky_probe", { target: "db" }, error, true);
		}

		assert.deepEqual(child.state().callStreak, {
			kind: "same-failure",
			name: "flaky_probe",
			args: '{"target":"db"}',
			count: 4,
		});

		child.call("flaky_probe", { target: "db" }, "ok", false);
		assert.deepEqual(
			[child.state().callStreak?.kind, child.state().callStreak?.count],
			["same-result", 1],
			"a success is not part of a failure streak",
		);
	});

	void it("compares the full arguments, not the capped preview", (t) => {
		const child = startChild(t);
		const long = "x".repeat(300);

		child.call("write", { path: "a.txt", content: `${long}1` }, "written");
		child.call("write", { path: "a.txt", content: `${long}2` }, "written");

		assert.equal(child.state().callStreak?.count, 1);
	});

	void it("is not reset by a nudge message, a run the nudge starts, or the model's text", (t) => {
		const child = startChild(t);
		const ctx = extensionContext();

		child.call("flaky_probe", { target: "db" }, "timeout", true);
		child.call("flaky_probe", { target: "db" }, "timeout", true);
		const activityBefore = child.state().lastActivityAt;

		t.mock.timers.tick(STEP_MS);
		child.recorder.emit({ type: "agent_end", messages: [] }, ctx);
		const idleSince = child.state().lastActivityAt;
		t.mock.timers.tick(30_000);

		// A request letter wakes the idle child: the runtime shows it and starts a run.
		const [start, end] = nudge();

		child.recorder.emit({ type: "agent_start" }, ctx);
		t.mock.timers.tick(STEP_MS);
		child.recorder.emit({ type: "turn_start", turnIndex: 0, timestamp: T0 }, ctx);
		t.mock.timers.tick(STEP_MS);
		child.recorder.emit(start, ctx);
		t.mock.timers.tick(STEP_MS);
		child.recorder.emit(end, ctx);
		t.mock.timers.tick(STEP_MS);
		const woken = child.state();

		assert.equal(woken.state, "waiting-model", "the run the nudge started is shown");
		assert.equal(woken.lastActivityAt, idleSince, "the nudge and the run it starts are not the child's own activity");
		assert.ok(activityBefore <= idleSince);
		assert.equal(woken.callStreak?.count, 2, "the nudge does not reset the counter");

		child.call("flaky_probe", { target: "db" }, "timeout", true);
		assert.equal(child.state().callStreak?.count, 3, "the same call after the nudge continues the streak");
	});

	void it("never counts a codemode script, its nested calls, or a call to the subagent tools", (t) => {
		const child = startChild(t);
		const ctx = extensionContext();

		// One write interval before each event, so the file shows every step.
		const step = (event: ToolExecutionStartEvent | ToolExecutionEndEvent) => {
			t.mock.timers.tick(STEP_MS);

			if (event.type === "tool_execution_start") child.recorder.emit(event, ctx);
			else child.recorder.emit(event, ctx);
		};

		for (let index = 0; index < 5; index++) {
			const id = `script-${index}`;
			step(toolStart(id, "codemode", { code: "await tools.probe({})" }));
			step(toolStart(`${id}/1`, "flaky_probe", { target: "db" }, id));
			step(toolEnd(`${id}/1`, "flaky_probe", "timeout", true, id));
			step(toolEnd(id, "codemode", "done", false));
		}

		assert.equal(child.state().callStreak, undefined, "a codemode script never starts a streak");

		// An adapter's script tool has another name; its nested calls mark it as a script.
		for (let index = 0; index < 5; index++) {
			const id = `exec-${index}`;
			step(toolStart(id, "exec", { code: "probe()" }));
			step(toolStart(`${id}/1`, "flaky_probe", { target: "db" }, id));
			step(toolEnd(`${id}/1`, "flaky_probe", "timeout", true, id));
			step(toolEnd(id, "exec", "probe failed", true));
		}

		assert.equal(child.state().callStreak, undefined, "a call that ran nested calls never starts a streak");

		for (let index = 0; index < 5; index++) child.call("subagent", { agent: "scout", task: "look" }, "still running");

		assert.equal(child.state().callStreak, undefined, "a sync wait on the child's own children never counts");
	});

	void it("starts over in a new generation", (t) => {
		const child = startChild(t);

		for (let index = 0; index < 3; index++) child.call("flaky_probe", {}, "timeout", true);
		child.recorder.emit({ type: "session_shutdown", reason: "reload" }, extensionContext());
		const next = new ExtensionRecorder();
		installChildStateRecorder(next.api, { PI_SUBAGENT_SESSION: child.sessionFile });
		next.emit(sessionStart("reload"), extensionContext());

		assert.equal(child.state().callStreak, undefined);
	});
});
