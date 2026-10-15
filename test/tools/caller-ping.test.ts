import { existsSync } from "node:fs";
import { mock } from "node:test";
import {
	assert,
	commandContext,
	createTestDir,
	describe,
	extensionContext,
	it,
	join,
	readFileSync,
	recordingUi,
	rmSync,
	subagentDoneExtension,
	toolContext,
	ExtensionRecorder,
	writeFileSync,
} from "../support/index.ts";
import { agentStartEvent, inputEvent } from "./extension-events.ts";

/** The first content block of a tool result when it is plain text. */
function firstTextBlock(result: { content: Array<{ type: string; text?: string }> }): string | undefined {
	return result.content.find((block) => block.type === "text")?.text;
}

/** A tool-execution context for the caller_ping tool. */
function toolContextFixture() {
	return toolContext({ hasUI: false, cwd: process.cwd() });
}

/** A command context whose notifications the test can read. */
function recordingUiWithNotify(notifications: string[]) {
	return recordingUi({
		notify: (message) => {
			notifications.push(message);
		},
	});
}

/** The real child extension with the loop-guard contract, loaded against a recorder. */
function loadLoopGuardChild() {
	const recorder = new ExtensionRecorder();
	subagentDoneExtension(recorder.api);

	return recorder;
}

function setupLoopGuardSession() {
	const dir = createTestDir();
	const sessionFile = join(dir, "child.jsonl");
	writeFileSync(sessionFile, "");
	const originalSession = process.env.PI_SUBAGENT_SESSION;
	const originalName = process.env.PI_SUBAGENT_NAME;
	const originalAutoExit = process.env.PI_SUBAGENT_AUTO_EXIT;
	process.env.PI_SUBAGENT_SESSION = sessionFile;
	process.env.PI_SUBAGENT_NAME = "Loop Guard Child";
	// The takeover machinery (input handler, disableAutoExitByOperator) only
	// registers under auto-exit, matching real auto-exit children.
	process.env.PI_SUBAGENT_AUTO_EXIT = "1";

	return {
		sessionFile,
		restore: () => {
			if (originalSession == null) delete process.env.PI_SUBAGENT_SESSION;
			else process.env.PI_SUBAGENT_SESSION = originalSession;

			if (originalName == null) delete process.env.PI_SUBAGENT_NAME;
			else process.env.PI_SUBAGENT_NAME = originalName;

			if (originalAutoExit == null) delete process.env.PI_SUBAGENT_AUTO_EXIT;
			else process.env.PI_SUBAGENT_AUTO_EXIT = originalAutoExit;
			rmSync(dir, { recursive: true, force: true });
		},
	};
}

void describe("caller_ping loop guard", () => {
	void it("rejects caller_ping outside a subagent session and falls back to the default name", async () => {
		mock.timers.enable({ apis: ["setTimeout"] });
		const exitMock = mock.method(process, "exit", () => {});
		const recorder = loadLoopGuardChild();
		const pingTool = recorder.tools.get("caller_ping");
		assert.ok(pingTool);
		const { sessionFile, restore } = setupLoopGuardSession();
		const originalName = process.env.PI_SUBAGENT_NAME;

		try {
			delete process.env.PI_SUBAGENT_SESSION;
			await assert.rejects(
				pingTool.execute("t1", { message: "no session" }, undefined, undefined, toolContextFixture()),
				/subagent contexts/,
			);

			process.env.PI_SUBAGENT_SESSION = sessionFile;
			delete process.env.PI_SUBAGENT_NAME;
			await pingTool.execute("t2", { message: "nameless" }, undefined, undefined, toolContextFixture());
			assert.equal(JSON.parse(readFileSync(`${sessionFile}.exit`, "utf8")).name, "subagent");
		} finally {
			exitMock.mock.restore();
			mock.timers.reset();

			if (originalName == null) delete process.env.PI_SUBAGENT_NAME;
			else process.env.PI_SUBAGENT_NAME = originalName;
			restore();
		}
	});

	void it("refuses a non-string message without writing a ping or arming the exit", async () => {
		mock.timers.enable({ apis: ["setTimeout"] });
		const exitMock = mock.method(process, "exit", () => {});
		const recorder = loadLoopGuardChild();
		const pingTool = recorder.tools.get("caller_ping");
		assert.ok(pingTool);
		const { sessionFile, restore } = setupLoopGuardSession();

		try {
			// The plain-JSON fallback schema delivers untyped params.
			await assert.rejects(
				pingTool.execute("t1", { message: 42 }, undefined, undefined, toolContextFixture()),
				/requires a string message/,
			);

			assert.equal(existsSync(`${sessionFile}.exit`), false, "no verdict may be recorded for a malformed ping");
			mock.timers.tick(751);
			assert.equal(exitMock.mock.callCount(), 0);
		} finally {
			exitMock.mock.restore();
			mock.timers.reset();
			restore();
		}
	});

	void it("describes itself to the model as an ask for help from the launching chat", () => {
		const pingTool = loadLoopGuardChild().tools.get("caller_ping");
		assert.ok(pingTool);

		assert.match(
			pingTool.description,
			/^Ask the launching chat for help, send your message there, then close this helper session\. The launching chat can later send follow-up instructions to continue this helper\. Call it once\.$/,
		);
	});

	void it("replaces an earlier error outcome with the ping", async () => {
		mock.timers.enable({ apis: ["setTimeout"] });
		const exitMock = mock.method(process, "exit", () => {});
		const recorder = loadLoopGuardChild();
		const pingTool = recorder.tools.get("caller_ping");
		assert.ok(pingTool);
		const { sessionFile, restore } = setupLoopGuardSession();

		try {
			writeFileSync(`${sessionFile}.exit`, JSON.stringify({ type: "error", errorMessage: "provider down" }));

			const result = await pingTool.execute(
				"t1",
				{ message: "need a decision" },
				undefined,
				undefined,
				toolContextFixture(),
			);

			assert.match(String(firstTextBlock(result)), /Ping sent/);
			const sidecar = JSON.parse(readFileSync(`${sessionFile}.exit`, "utf8"));
			assert.equal(sidecar.type, "ping");
			assert.equal(sidecar.message, "need a decision");
		} finally {
			exitMock.mock.restore();
			mock.timers.reset();
			restore();
		}
	});

	void it("arms a one-shot forced exit after the first durable ping", async () => {
		mock.timers.enable({ apis: ["setTimeout"] });
		const exitMock = mock.method(process, "exit", () => {});
		const recorder = loadLoopGuardChild();
		const pingTool = recorder.tools.get("caller_ping");
		assert.ok(pingTool);
		const { sessionFile, restore } = setupLoopGuardSession();

		try {
			const result = await pingTool.execute(
				"t1",
				{ message: "placeholder" },
				undefined,
				undefined,
				toolContextFixture(),
			);

			assert.match(String(firstTextBlock(result)), /Ping sent/);
			assert.equal(JSON.parse(readFileSync(`${sessionFile}.exit`, "utf8")).type, "ping");
			assert.equal(exitMock.mock.callCount(), 0);
			mock.timers.tick(751);
			assert.equal(exitMock.mock.callCount(), 1);
			assert.equal(exitMock.mock.calls[0]?.arguments[0], 0);
		} finally {
			exitMock.mock.restore();
			mock.timers.reset();
			restore();
		}
	});

	void it("one-shots by attempts: a refused first ping still blocks the second", async () => {
		mock.timers.enable({ apis: ["setTimeout"] });
		const exitMock = mock.method(process, "exit", () => {});
		const recorder = loadLoopGuardChild();
		const pingTool = recorder.tools.get("caller_ping");
		assert.ok(pingTool);
		const { sessionFile, restore } = setupLoopGuardSession();

		try {
			writeFileSync(`${sessionFile}.exit`, JSON.stringify({ type: "done", outputTokens: 9 }));

			const refused = await pingTool.execute(
				"t1",
				{ message: "tri-state" },
				undefined,
				undefined,
				toolContextFixture(),
			);

			assert.match(String(firstTextBlock(refused)), /already recorded/);
			await assert.rejects(
				pingTool.execute("t2", { message: "tri-state" }, undefined, undefined, toolContextFixture()),
				/caller_ping/,
			);
		} finally {
			exitMock.mock.restore();
			mock.timers.reset();
			restore();
		}
	});

	void it("throws on repeat pings and never stacks exit timers", async () => {
		mock.timers.enable({ apis: ["setTimeout"] });
		const exitMock = mock.method(process, "exit", () => {});
		const recorder = loadLoopGuardChild();
		const pingTool = recorder.tools.get("caller_ping");
		assert.ok(pingTool);
		const { restore } = setupLoopGuardSession();

		try {
			await pingTool.execute("t1", { message: "placeholder" }, undefined, undefined, toolContextFixture());
			await assert.rejects(
				pingTool.execute("t2", { message: "placeholder" }, undefined, undefined, toolContextFixture()),
				/caller_ping/,
			);
			await assert.rejects(
				pingTool.execute("t3", { message: "placeholder" }, undefined, undefined, toolContextFixture()),
				/caller_ping/,
			);
			mock.timers.tick(751);
			assert.equal(exitMock.mock.callCount(), 1);
		} finally {
			exitMock.mock.restore();
			mock.timers.reset();
			restore();
		}
	});

	void it("arms the exit for an already-owned outcome but never claims the ping was sent", async () => {
		mock.timers.enable({ apis: ["setTimeout"] });
		const exitMock = mock.method(process, "exit", () => {});
		const recorder = loadLoopGuardChild();
		const pingTool = recorder.tools.get("caller_ping");
		assert.ok(pingTool);
		const { sessionFile, restore } = setupLoopGuardSession();

		try {
			writeFileSync(`${sessionFile}.exit`, JSON.stringify({ type: "done", outputTokens: 3 }));

			const result = await pingTool.execute(
				"t1",
				{ message: "placeholder" },
				undefined,
				undefined,
				toolContextFixture(),
			);

			const text = String(firstTextBlock(result));
			assert.match(text, /already recorded/);
			assert.doesNotMatch(text, /Ping sent/);
			assert.equal(JSON.parse(readFileSync(`${sessionFile}.exit`, "utf8")).type, "done");
			mock.timers.tick(751);
			// The done sidecar is durable, so the backstop must still enforce
			// delivery: the parent only consumes outcomes on process exit.
			assert.equal(exitMock.mock.callCount(), 1);
			assert.equal(exitMock.mock.calls[0]?.arguments[0], 0);
			await assert.rejects(
				pingTool.execute("t2", { message: "placeholder" }, undefined, undefined, toolContextFixture()),
				/caller_ping/,
			);
		} finally {
			exitMock.mock.restore();
			mock.timers.reset();
			restore();
		}
	});

	void it("cancels the forced exit when the operator takes over after arming", async () => {
		mock.timers.enable({ apis: ["setTimeout"] });
		const exitMock = mock.method(process, "exit", () => {});
		const { restore } = setupLoopGuardSession();
		// The takeover handlers only register under auto-exit, so the env must be
		// in place before the extension factory runs.
		const recorder = loadLoopGuardChild();
		const pingTool = recorder.tools.get("caller_ping");
		assert.ok(pingTool);

		try {
			await pingTool.execute("t1", { message: "placeholder" }, undefined, undefined, toolContextFixture());

			recorder.emit(agentStartEvent(), extensionContext());

			recorder.emit(inputEvent(undefined), extensionContext());
			mock.timers.tick(751);
			assert.equal(exitMock.mock.callCount(), 0);
		} finally {
			exitMock.mock.restore();
			mock.timers.reset();
			restore();
		}
	});

	void it("keeps the exit cancelled on a second takeover input and never re-arms without a durable ping", async () => {
		mock.timers.enable({ apis: ["setTimeout"] });
		const exitMock = mock.method(process, "exit", () => {});
		const { restore } = setupLoopGuardSession();
		const recorder = loadLoopGuardChild();
		const pingTool = recorder.tools.get("caller_ping");
		assert.ok(pingTool);
		const autoExitCommand = recorder.commands.get("auto-exit");
		assert.ok(autoExitCommand);

		try {
			await pingTool.execute("t1", { message: "placeholder" }, undefined, undefined, toolContextFixture());

			recorder.emit(agentStartEvent(), extensionContext());

			recorder.emit(inputEvent(undefined), extensionContext());

			// A second operator input hits the already-disabled early return.
			recorder.emit(inputEvent(undefined), extensionContext());
			mock.timers.tick(751);
			assert.equal(exitMock.mock.callCount(), 0);

			// /auto-exit after a takeover that never armed a ping must not arm one.
			await autoExitCommand.handler("", commandContext());
			mock.timers.tick(751);
			assert.equal(exitMock.mock.callCount(), 1);

			// Fresh child: takeover without any ping, then /auto-exit. No
			// durable outcome exists, so the re-arm gate must stay closed.
			const fresh = loadLoopGuardChild();
			const freshPing = fresh.tools.get("caller_ping");
			assert.ok(freshPing);
			const freshCommand = fresh.commands.get("auto-exit");
			assert.ok(freshCommand);

			fresh.emit(agentStartEvent(), extensionContext());

			fresh.emit(inputEvent(undefined), extensionContext());
			await freshCommand.handler("", commandContext());
			mock.timers.tick(751);
			assert.equal(exitMock.mock.callCount(), 1);
		} finally {
			exitMock.mock.restore();
			mock.timers.reset();
			restore();
		}
	});

	void it("re-arms the forced exit when /auto-exit re-enables autonomous closing", async () => {
		mock.timers.enable({ apis: ["setTimeout"] });
		const exitMock = mock.method(process, "exit", () => {});
		const { restore } = setupLoopGuardSession();
		const recorder = loadLoopGuardChild();
		const pingTool = recorder.tools.get("caller_ping");
		assert.ok(pingTool);
		const autoExitCommand = recorder.commands.get("auto-exit");
		assert.ok(autoExitCommand);

		try {
			await pingTool.execute("t1", { message: "placeholder" }, undefined, undefined, toolContextFixture());

			recorder.emit(agentStartEvent(), extensionContext());

			recorder.emit(inputEvent(undefined), extensionContext());
			mock.timers.tick(751);
			assert.equal(exitMock.mock.callCount(), 0);
			await autoExitCommand.handler("", commandContext());
			mock.timers.tick(751);
			assert.equal(exitMock.mock.callCount(), 1);
			assert.equal(exitMock.mock.calls[0]?.arguments[0], 0);
		} finally {
			exitMock.mock.restore();
			mock.timers.reset();
			restore();
		}
	});

	void it("notifies and does nothing when /auto-exit runs while already enabled", async () => {
		mock.timers.enable({ apis: ["setTimeout"] });
		const exitMock = mock.method(process, "exit", () => {});
		const { restore } = setupLoopGuardSession();
		const recorder = loadLoopGuardChild();
		const autoExitCommand = recorder.commands.get("auto-exit");
		assert.ok(autoExitCommand);

		try {
			const notifications: string[] = [];
			const ctx = commandContext({ ui: recordingUiWithNotify(notifications) });
			await autoExitCommand.handler("", ctx);
			assert.deepEqual(notifications, ["Auto-exit is already enabled."]);
			mock.timers.tick(751);
			assert.equal(exitMock.mock.callCount(), 0);
		} finally {
			exitMock.mock.restore();
			mock.timers.reset();
			restore();
		}
	});
});
