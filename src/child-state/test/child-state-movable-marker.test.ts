import type { SessionStartEvent, ToolExecutionStartEvent } from "@earendil-works/pi-coding-agent";
import {
	currentRunId,
	listForegroundCalls,
	type MoveCommitter,
	registerForegroundCall,
	setBashUnavailable,
	setMoveRefusal,
} from "../../jobs/foreground-bash-calls.ts";
import { installChildStateRecorder } from "../child-state-recorder.ts";
import { RECORDED_SESSION_WORK } from "../../jobs/recorded-session-work.ts";
import { readChildStateSidecar, writeChildStateSidecar } from "../child-state-sidecar.ts";
import { readFileSync } from "node:fs";
import { afterEach, assert, createTestDir, describe, it, join, writeFileSync } from "../../../test/support/index.ts";
import { extensionContext } from "../../../test/support/extension-context.ts";
import { ExtensionRecorder } from "../../../test/support/extension-recorder.ts";
import { childStateFixture } from "../../../test/support/observation-sessions.ts";
import { resetRuntimeSlots } from "../../../test/support/runtime-slots.ts";

const T0 = 1_800_000_000_000;

const PAST_THE_WRITE_INTERVAL_MS = 1000;

const NONCE = "0123456789abcdef0123456789abcdef";

const COMMITTER: MoveCommitter = {
	prepare: async () => {},
	commit: () => ({ moved: false, reason: "not in this test" }),
};

function sessionStart() {
	return { type: "session_start", reason: "startup" } satisfies SessionStartEvent;
}

function toolStart(toolCallId: string, toolName: string, command: string) {
	return { type: "tool_execution_start", toolCallId, toolName, args: { command } } satisfies ToolExecutionStartEvent;
}

function recorded() {
	const sessionFile = join(createTestDir(), "child.jsonl");

	writeFileSync(sessionFile, "");
	const recorder = new ExtensionRecorder();

	installChildStateRecorder(recorder.api, RECORDED_SESSION_WORK, { PI_SUBAGENT_SESSION: sessionFile });

	const movable = () => {
		const read = readChildStateSidecar(sessionFile);

		assert.equal(read.kind, "ok", JSON.stringify(read));

		return read.kind === "ok" ? read.state.runningTools.map((tool) => [tool.id, tool.movable ?? false]) : [];
	};

	return { recorder, sessionFile, movable };
}

function register(callId: string, command: string) {
	return registerForegroundCall(
		{ callId, runId: currentRunId(), command, startedAt: T0, parentId: undefined },
		COMMITTER,
	);
}

void describe("the state file's movable marker (review item 7)", () => {
	afterEach(() => resetRuntimeSlots("foregroundBash"));

	void it("marks a running call movable while pi-subagents' bash wrapper holds it, not by the tool's name, and drops the mark when the call leaves the registry", (t) => {
		t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: T0 });
		resetRuntimeSlots("foregroundBash");
		setBashUnavailable(undefined);
		const { recorder, movable } = recorded();
		const ctx = extensionContext();

		recorder.emit(sessionStart(), ctx);
		recorder.emit(toolStart("call-1", "bash", "npm test"), ctx);
		recorder.emit(toolStart("call-2", "bash", "ls"), ctx);
		const unregister = register("call-1", "npm test");
		const [{ invocation } = { invocation: "" }] = listForegroundCalls();

		assert.match(invocation, /^[0-9a-f]{32}$/);
		t.mock.timers.tick(PAST_THE_WRITE_INTERVAL_MS);
		assert.deepEqual(movable(), [
			["call-1", invocation],
			["call-2", false],
		]);
		unregister();
		t.mock.timers.tick(PAST_THE_WRITE_INTERVAL_MS);
		assert.deepEqual(movable(), [
			["call-1", false],
			["call-2", false],
		]);
	});

	void it("marks nothing while a move would be refused or pi-subagents does not run the session's bash", (t) => {
		t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: T0 });
		resetRuntimeSlots("foregroundBash");
		const { recorder, movable } = recorded();
		const ctx = extensionContext();

		recorder.emit(sessionStart(), ctx);
		recorder.emit(toolStart("call-1", "bash", "npm test"), ctx);
		register("call-1", "npm test");
		const [{ invocation } = { invocation: "" }] = listForegroundCalls();

		t.mock.timers.tick(PAST_THE_WRITE_INTERVAL_MS);
		assert.deepEqual(movable(), [["call-1", false]], "the slot's default: the bash is not ours");
		setBashUnavailable(undefined);
		setMoveRefusal("the durable turn is off");
		t.mock.timers.tick(PAST_THE_WRITE_INTERVAL_MS);
		assert.deepEqual(movable(), [["call-1", false]], "a refused move offers none");
		setMoveRefusal(undefined);
		t.mock.timers.tick(PAST_THE_WRITE_INTERVAL_MS);
		assert.deepEqual(movable(), [["call-1", invocation]]);
	});

	void it("reads a file without the marker, or with any value but an invocation nonce, as offering no movable call (review F3)", () => {
		const sessionFile = join(createTestDir(), "child.jsonl");
		const tool = { name: "bash", args: '{"command":"ls"}', startedAt: T0 };

		const runningTools = [
			{ id: "old", ...tool },
			{ id: "odd", ...tool, movable: "yes" },
			{ id: "flag", ...tool, movable: true },
			{ id: "new", ...tool, movable: NONCE },
		];

		writeChildStateSidecar(sessionFile, childStateFixture());
		const stored = readFileSync(`${sessionFile}.state`, "utf8");

		writeFileSync(`${sessionFile}.state`, JSON.stringify({ ...JSON.parse(stored), runningTools }));
		const read = readChildStateSidecar(sessionFile);

		assert.equal(read.kind, "ok");
		assert.deepEqual(read.kind === "ok" ? read.state.runningTools.map((entry) => [entry.id, entry.movable]) : [], [
			["old", undefined],
			["odd", undefined],
			["flag", undefined],
			["new", NONCE],
		]);
	});
});
