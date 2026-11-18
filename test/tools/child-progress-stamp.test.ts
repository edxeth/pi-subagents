import type { MessageEndEvent, ToolExecutionEndEvent } from "@earendil-works/pi-coding-agent";
import { readSubagentProgressSidecar } from "../../src/session/progress-sidecar.ts";
import { PI_SUBAGENT_IDLE_TIMEOUT, PI_SUBAGENT_TIMEOUT_STARTED_AT } from "../../src/tools/timeout-reminders.ts";
import { afterEach, assert, createTestDir, describe, it, join, mkdirSync, writeFileSync } from "../support/index.ts";
import { extensionContext } from "../support/extension-context.ts";
import { ExtensionRecorder } from "../support/extension-recorder.ts";
import { subagentDoneExtension } from "../support/project.ts";
import { sessionShutdownEvent } from "./extension-events.ts";

const CHILD_ENV = ["PI_SUBAGENT_SESSION", PI_SUBAGENT_IDLE_TIMEOUT, PI_SUBAGENT_TIMEOUT_STARTED_AT] as const;

const savedEnv = new Map(CHILD_ENV.map((name) => [name, process.env[name]]));

function toolExecutionEnd(toolCallId: string, parentToolCallId?: string): ToolExecutionEndEvent {
	const event: ToolExecutionEndEvent = {
		type: "tool_execution_end",
		toolCallId,
		toolName: "bash",
		result: { content: [{ type: "text", text: "ok" }], details: {} },
		isError: false,
	};

	if (parentToolCallId !== undefined) event.parentToolCallId = parentToolCallId;

	return event;
}

function messageEnd(role: "assistant" | "user"): MessageEndEvent {
	return {
		type: "message_end",
		message:
			role === "assistant"
				? {
						role,
						content: [{ type: "text", text: "working" }],
						api: "openai-responses",
						provider: "test",
						model: "test-model",
						usage: {
							input: 0,
							output: 0,
							cacheRead: 0,
							cacheWrite: 0,
							totalTokens: 0,
							cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
						},
						stopReason: "stop",
						timestamp: 0,
					}
				: { role, content: [{ type: "text", text: "steer" }], timestamp: 0 },
	};
}

/** Load the real child extension for a child whose session lives in a fresh directory. */
function loadChild(idleTimeout: string | undefined) {
	const sessionFile = join(createTestDir(), "child.jsonl");
	writeFileSync(sessionFile, "");
	process.env.PI_SUBAGENT_SESSION = sessionFile;

	if (idleTimeout === undefined) delete process.env[PI_SUBAGENT_IDLE_TIMEOUT];
	else process.env[PI_SUBAGENT_IDLE_TIMEOUT] = idleTimeout;
	// The parent sets the run's start instant with every budget.
	process.env[PI_SUBAGENT_TIMEOUT_STARTED_AT] = String(Date.now());
	const recorder = new ExtensionRecorder();
	subagentDoneExtension(recorder.api);

	return { recorder, sessionFile };
}

void describe("child progress stamp for the parent's idle clock", () => {
	afterEach(() => {
		for (const [name, value] of savedEnv) {
			if (value === undefined) delete process.env[name];
			else process.env[name] = value;
		}
	});

	void it("records a completed nested call", () => {
		const { recorder, sessionFile } = loadChild("30");

		recorder.emit(toolExecutionEnd("outer/1", "outer"), extensionContext());
		const stamp = readSubagentProgressSidecar(sessionFile);
		assert.ok(stamp, "a nested completion is recorded");
		assert.ok(stamp.startsWith(`${process.pid}:`), "the stamp names this process, so a restart never repeats it");
	});

	// A no-session child has no transcript, so the stamp is the parent's only view of
	// ordinary work: top-level tool calls and the child's own messages.
	void it("records a completed top-level tool call", () => {
		const { recorder, sessionFile } = loadChild("30");

		recorder.emit(toolExecutionEnd("outer"), extensionContext());
		assert.ok(readSubagentProgressSidecar(sessionFile));
	});

	void it("records a finished assistant message but not a user-role message the runtime sent", (t) => {
		t.mock.timers.enable({ apis: ["Date"], now: 1_000_000 });
		const { recorder, sessionFile } = loadChild("30");

		recorder.emit(messageEnd("user"), extensionContext());
		assert.equal(readSubagentProgressSidecar(sessionFile), undefined, "a prompt or steer is not the child's work");

		recorder.emit(messageEnd("assistant"), extensionContext());
		const first = readSubagentProgressSidecar(sessionFile);
		assert.ok(first);

		t.mock.timers.tick(1000);
		recorder.emit(messageEnd("user"), extensionContext());
		assert.equal(readSubagentProgressSidecar(sessionFile), first, "a later steer leaves the stamp unchanged");
	});

	void it("reports a missing stamp as absent but lets any other read failure through", () => {
		const sessionFile = join(createTestDir(), "child.jsonl");
		assert.equal(readSubagentProgressSidecar(sessionFile), undefined);

		// A directory in the sidecar's place fails with EISDIR, which is not "no stamp yet".
		mkdirSync(`${sessionFile}.progress`);
		assert.throws(() => readSubagentProgressSidecar(sessionFile), { code: "EISDIR" });
	});

	void it("writes at most one stamp per second and changes the stamp on the next write", (t) => {
		t.mock.timers.enable({ apis: ["Date"], now: 1_000_000 });
		const { recorder, sessionFile } = loadChild("30");

		recorder.emit(toolExecutionEnd("outer/1", "outer"), extensionContext());
		const first = readSubagentProgressSidecar(sessionFile);

		t.mock.timers.tick(500);
		recorder.emit(toolExecutionEnd("outer/2", "outer"), extensionContext());
		assert.equal(readSubagentProgressSidecar(sessionFile), first, "completions inside one second share a write");

		t.mock.timers.tick(500);
		recorder.emit(toolExecutionEnd("outer/3", "outer"), extensionContext());
		const third = readSubagentProgressSidecar(sessionFile);
		assert.ok(third);
		assert.notEqual(third, first, "a later completion changes the stamp");
	});

	void it("records nothing when the parent set no idle budget", () => {
		const { recorder, sessionFile } = loadChild(undefined);

		recorder.emit(toolExecutionEnd("outer/1", "outer"), extensionContext());
		assert.equal(readSubagentProgressSidecar(sessionFile), undefined);
	});

	void it("shuts down without error when no nested call ever recorded a stamp", () => {
		const { recorder, sessionFile } = loadChild("30");

		assert.doesNotThrow(() => recorder.emit(sessionShutdownEvent(), extensionContext()));
		assert.equal(readSubagentProgressSidecar(sessionFile), undefined);
	});

	void it("removes the stamp when the child session shuts down", () => {
		const { recorder, sessionFile } = loadChild("30");

		recorder.emit(toolExecutionEnd("outer/1", "outer"), extensionContext());
		assert.ok(readSubagentProgressSidecar(sessionFile));
		recorder.emit(sessionShutdownEvent(), extensionContext());
		assert.equal(readSubagentProgressSidecar(sessionFile), undefined);
	});
});
