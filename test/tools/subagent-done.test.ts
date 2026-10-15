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
	toolContext,
	rmSync,
	shouldAutoExitOnAgentEnd,
	shouldMarkUserTookOver,
	shouldRegisterSubagentDone,
	sleep,
	subagentDoneExtension,
	ExtensionRecorder,
	writeFileSync,
} from "../support/index.ts";
import {
	agentEndEvent,
	agentStartEvent,
	beforeAgentStartEvent,
	legacyBeforeAgentStartEvent,
	inputEvent,
	messageEndEvent,
	sessionShutdownEvent,
	sessionStartEvent,
} from "./extension-events.ts";
import { assistantMessage, toolResultMessage, userMessage } from "./agent-loop-messages.ts";
import { FixtureTui } from "../support/tui-stub.ts";
import { rendererTheme } from "../support/theme.ts";
import { stripAnsi } from "./overlay-harness.ts";

/** The real child extension loaded against a recorder. */
function loadChild(): ExtensionRecorder {
	const recorder = new ExtensionRecorder();
	subagentDoneExtension(recorder.api);

	return recorder;
}

/** A tool-execution context for the child extension's tools. */
function toolContextFixture(counter: { shutdowns: number }) {
	return toolContext({ hasUI: false, cwd: process.cwd(), shutdown: () => counter.shutdowns++ });
}

/** Load the child extension with the set_tab_title env pinned to the given values. */
function loadChildTools(env: { setTabTitle?: string; denyTools?: string }): ExtensionRecorder {
	const original = process.env.PI_SUBAGENT_ENABLE_SET_TAB_TITLE;
	const originalDeny = process.env.PI_DENY_TOOLS;

	if (env.setTabTitle === undefined) delete process.env.PI_SUBAGENT_ENABLE_SET_TAB_TITLE;
	else process.env.PI_SUBAGENT_ENABLE_SET_TAB_TITLE = env.setTabTitle;

	if (env.denyTools === undefined) delete process.env.PI_DENY_TOOLS;
	else process.env.PI_DENY_TOOLS = env.denyTools;

	try {
		return loadChild();
	} finally {
		restoreEnv({ PI_SUBAGENT_ENABLE_SET_TAB_TITLE: original, PI_DENY_TOOLS: originalDeny });
	}
}

/** A context whose `shutdown` calls the test can count. */
function contextCountingShutdown(counter: { shutdowns: number }, ui?: Parameters<typeof recordingUi>[0]) {
	return extensionContext({
		ui: recordingUi(ui),
		shutdown: () => {
			counter.shutdowns += 1;
		},
	});
}

function restoreEnv(overrides: Record<string, string | undefined>): void {
	for (const [key, value] of Object.entries(overrides)) {
		if (value == null) delete process.env[key];
		else process.env[key] = value;
	}
}

void describe("subagent-done.ts", () => {
	void describe("shouldMarkUserTookOver", () => {
		void it("ignores the initial injected task before the first agent run", () => {
			assert.equal(shouldMarkUserTookOver(false), false);
		});

		void it("treats later input as manual takeover", () => {
			assert.equal(shouldMarkUserTookOver(true), true);
		});

		void it("treats streaming steers and queued follow-ups as takeover", () => {
			assert.equal(shouldMarkUserTookOver(false, "steer"), true);
			assert.equal(shouldMarkUserTookOver(false, "followUp"), true);
		});
	});

	void describe("shouldAutoExitOnAgentEnd", () => {
		void it("auto-exits after normal completion", () => {
			const messages = [assistantMessage("stop")];
			assert.equal(shouldAutoExitOnAgentEnd(messages), true);
		});

		void it("auto-exits after normal completion even when the user sent the prompt", () => {
			const messages = [assistantMessage("stop")];
			assert.equal(shouldAutoExitOnAgentEnd(messages), true);
		});

		void it("stays open after Escape aborts the run", () => {
			const messages = [assistantMessage("aborted")];
			assert.equal(shouldAutoExitOnAgentEnd(messages), false);
		});

		void it("auto-exits after provider error when there are no usable text messages", () => {
			const messages = [assistantMessage("error", "Provider overload")];

			assert.equal(shouldAutoExitOnAgentEnd(messages), true);
		});

		void it("defaults to auto-exit when there are no assistant messages", () => {
			const messages = [userMessage(), toolResultMessage()];
			assert.equal(shouldAutoExitOnAgentEnd(messages), true);
		});

		void it("defaults to auto-exit when messages are missing", () => {
			assert.equal(shouldAutoExitOnAgentEnd(undefined), true);
		});
	});

	void describe("shouldRegisterSubagentDone", () => {
		void it("hides subagent_done for auto-exit agents", () => {
			assert.equal(shouldRegisterSubagentDone(true, []), false);
		});

		void it("respects explicit deny lists", () => {
			assert.equal(shouldRegisterSubagentDone(false, ["subagent_done"]), false);
		});

		void it("keeps subagent_done for manual-close background agents", () => {
			assert.equal(shouldRegisterSubagentDone(false, []), true);
		});

		void it("hides subagent_done for manual-close interactive agents", () => {
			assert.equal(shouldRegisterSubagentDone(false, [], true), false);
		});

		void it("hides subagent_done for auto-exit interactive agents", () => {
			assert.equal(shouldRegisterSubagentDone(true, [], true), false);
		});
	});

	void describe("session_start denied-tool enforcement", () => {
		void it("ignores stale contexts in delayed enforcement callbacks", () => {
			mock.timers.enable({ apis: ["setTimeout"] });

			try {
				const recorder = loadChild();
				let stale = false;
				let activeTools = ["read"];

				recorder.getActiveTools = () => {
					if (stale) throw new Error("stale context");

					return activeTools;
				};

				recorder.setActiveTools = (toolNames: string[]) => {
					if (stale) throw new Error("stale context");
					activeTools = [...toolNames];
				};

				recorder.emit(sessionStartEvent(), extensionContext());
				stale = true;

				assert.doesNotThrow(() => mock.timers.tick(250));
			} finally {
				mock.timers.reset();
			}
		});
	});

	void describe("caller_ping extension tools", () => {
		void it("writes done sidecars on shutdown for all child lifecycle modes", () => {
			const cases = [
				{ name: "interactive auto-exit", autoExit: true, surface: "pane-1" },
				{ name: "interactive manual", autoExit: false, surface: "pane-1" },
				{ name: "background auto-exit", autoExit: true, surface: undefined },
				{ name: "background manual", autoExit: false, surface: undefined },
			];

			const originalSession = process.env.PI_SUBAGENT_SESSION;
			const originalAutoExit = process.env.PI_SUBAGENT_AUTO_EXIT;
			const originalSurface = process.env.PI_SUBAGENT_SURFACE;
			const dir = createTestDir();

			try {
				for (const testCase of cases) {
					const recorder = loadChild();
					const sessionFile = join(dir, `${testCase.name.replace(/\s/g, "-")}.jsonl`);
					writeFileSync(sessionFile, "");

					process.env.PI_SUBAGENT_SESSION = sessionFile;

					if (testCase.autoExit) process.env.PI_SUBAGENT_AUTO_EXIT = "1";
					else delete process.env.PI_SUBAGENT_AUTO_EXIT;

					if (testCase.surface) process.env.PI_SUBAGENT_SURFACE = testCase.surface;
					else delete process.env.PI_SUBAGENT_SURFACE;

					const message = assistantMessage("stop", undefined, 23);
					recorder.emit(
						messageEndEvent(message),
						extensionContext({ getContextUsage: () => ({ tokens: 145_000, contextWindow: 200_000, percent: 72.5 }) }),
					);
					recorder.emit(sessionShutdownEvent(), extensionContext());

					assert.deepEqual(
						JSON.parse(readFileSync(`${sessionFile}.exit`, "utf8")),
						{
							type: "done",
							outputTokens: 23,
							contextTokens: 145_000,
							contextWindow: 200_000,
						},
						testCase.name,
					);
				}
			} finally {
				restoreEnv({
					PI_SUBAGENT_SESSION: originalSession,
					PI_SUBAGENT_AUTO_EXIT: originalAutoExit,
					PI_SUBAGENT_SURFACE: originalSurface,
				});
				rmSync(dir, { recursive: true, force: true });
			}
		});

		void it("registers caller_ping and writes a ping exit sidecar", async () => {
			const recorder = loadChild();
			const pingTool = recorder.tools.get("caller_ping");
			assert.ok(pingTool);

			const dir = createTestDir();
			const sessionFile = join(dir, "child.jsonl");
			writeFileSync(sessionFile, "");

			const originalSession = process.env.PI_SUBAGENT_SESSION;
			const originalName = process.env.PI_SUBAGENT_NAME;
			// caller_ping now arms a hard-exit backstop; keep it mocked so the
			// test runner survives the armed timer.
			mock.timers.enable({ apis: ["setTimeout"] });
			const exitMock = mock.method(process, "exit", () => {});

			try {
				process.env.PI_SUBAGENT_SESSION = sessionFile;
				process.env.PI_SUBAGENT_NAME = "Ping Child";
				recorder.emit(messageEndEvent(assistantMessage("stop", undefined, 11)), extensionContext());
				const counter = { shutdowns: 0 };
				await pingTool.execute("tool-1", { message: "Need help" }, undefined, undefined, toolContextFixture(counter));
				mock.timers.tick(0);

				assert.equal(counter.shutdowns, 1);
				assert.deepEqual(JSON.parse(readFileSync(`${sessionFile}.exit`, "utf8")), {
					type: "ping",
					name: "Ping Child",
					message: "Need help",
					outputTokens: 11,
				});
			} finally {
				exitMock.mock.restore();
				mock.timers.reset();

				restoreEnv({ PI_SUBAGENT_SESSION: originalSession, PI_SUBAGENT_NAME: originalName });
				rmSync(dir, { recursive: true, force: true });
			}
		});

		void it("keeps auto-exit agents open for streaming follow-ups", async () => {
			const dir = createTestDir();
			const sessionFile = join(dir, "child.jsonl");
			writeFileSync(sessionFile, "");

			const originalSession = process.env.PI_SUBAGENT_SESSION;
			const originalAutoExit = process.env.PI_SUBAGENT_AUTO_EXIT;

			try {
				process.env.PI_SUBAGENT_SESSION = sessionFile;
				process.env.PI_SUBAGENT_AUTO_EXIT = "1";
				const recorder = loadChild();

				const counter = { shutdowns: 0 };
				const ctx = contextCountingShutdown(counter);
				recorder.emit(agentStartEvent(), ctx);
				recorder.emit(inputEvent("followUp"), ctx);
				// Simulate the real event sequence: after user input, a new agent_start
				// fires before agent_end processes the follow-up turn.
				recorder.emit(agentStartEvent(), ctx);
				recorder.emit(agentEndEvent([assistantMessage("stop")]), ctx);
				await sleep(0);

				assert.equal(counter.shutdowns, 0);
				assert.throws(() => readFileSync(`${sessionFile}.exit`, "utf8"));
			} finally {
				restoreEnv({ PI_SUBAGENT_SESSION: originalSession, PI_SUBAGENT_AUTO_EXIT: originalAutoExit });
				rmSync(dir, { recursive: true, force: true });
			}
		});

		void it("keeps auto-exit agents open after Escape then steer", async () => {
			const dir = createTestDir();
			const sessionFile = join(dir, "child.jsonl");
			writeFileSync(sessionFile, "");

			const originalSession = process.env.PI_SUBAGENT_SESSION;
			const originalAutoExit = process.env.PI_SUBAGENT_AUTO_EXIT;

			try {
				process.env.PI_SUBAGENT_SESSION = sessionFile;
				process.env.PI_SUBAGENT_AUTO_EXIT = "1";
				const recorder = loadChild();

				const counter = { shutdowns: 0 };
				const ctx = contextCountingShutdown(counter, { notify: () => {}, setStatus: () => {} });
				// 1. Agent starts working
				recorder.emit(agentStartEvent(), ctx);

				// 2. User presses Escape — agent turn aborted
				recorder.emit(agentEndEvent([assistantMessage("aborted")]), ctx);
				assert.equal(counter.shutdowns, 0, "aborted turn should not shutdown");

				// 3. User types a question
				recorder.emit(inputEvent("steer"), ctx);

				// 4. New turn starts to process the question
				recorder.emit(agentStartEvent(), ctx);

				// 5. Agent answers the question — should NOT auto-exit
				recorder.emit(agentEndEvent([assistantMessage("stop")]), ctx);
				await sleep(0);

				assert.equal(counter.shutdowns, 0, "should not auto-exit after user interaction");
				assert.throws(() => readFileSync(`${sessionFile}.exit`, "utf8"));
			} finally {
				restoreEnv({ PI_SUBAGENT_SESSION: originalSession, PI_SUBAGENT_AUTO_EXIT: originalAutoExit });
				rmSync(dir, { recursive: true, force: true });
			}
		});

		void it("keeps interactive auto-exit agents open after Escape alone", async () => {
			const dir = createTestDir();
			const sessionFile = join(dir, "child.jsonl");
			writeFileSync(sessionFile, "");

			const originalSession = process.env.PI_SUBAGENT_SESSION;
			const originalAutoExit = process.env.PI_SUBAGENT_AUTO_EXIT;
			const originalSurface = process.env.PI_SUBAGENT_SURFACE;

			try {
				process.env.PI_SUBAGENT_SESSION = sessionFile;
				process.env.PI_SUBAGENT_AUTO_EXIT = "1";
				process.env.PI_SUBAGENT_SURFACE = "pane:test";
				const recorder = loadChild();

				const counter = { shutdowns: 0 };
				const ctx = contextCountingShutdown(counter, { notify: () => {}, setStatus: () => {} });
				// 1. Agent starts working on an interactive pane
				recorder.emit(agentStartEvent(), ctx);

				// 2. User presses Escape — agent turn aborted
				recorder.emit(agentEndEvent([assistantMessage("aborted")]), ctx);
				assert.equal(counter.shutdowns, 0, "aborted turn should not shutdown");

				// 3. New autonomous turn starts (retry/nudge)
				recorder.emit(agentStartEvent(), ctx);

				// 4. Agent completes normally — should NOT auto-exit because
				//    Escape permanently disabled auto-exit for interactive agents
				recorder.emit(agentEndEvent([assistantMessage("stop")]), ctx);
				await sleep(0);

				assert.equal(counter.shutdowns, 0, "should not auto-exit after Escape in interactive mode");
				assert.throws(() => readFileSync(`${sessionFile}.exit`, "utf8"));
			} finally {
				restoreEnv({
					PI_SUBAGENT_SESSION: originalSession,
					PI_SUBAGENT_AUTO_EXIT: originalAutoExit,
					PI_SUBAGENT_SURFACE: originalSurface,
				});
				rmSync(dir, { recursive: true, force: true });
			}
		});

		void it("shows auto-exit disabled status after Escape on interactive pane", () => {
			const dir = createTestDir();
			const sessionFile = join(dir, "child.jsonl");
			writeFileSync(sessionFile, "");

			const originalSession = process.env.PI_SUBAGENT_SESSION;
			const originalAutoExit = process.env.PI_SUBAGENT_AUTO_EXIT;
			const originalSurface = process.env.PI_SUBAGENT_SURFACE;

			try {
				process.env.PI_SUBAGENT_SESSION = sessionFile;
				process.env.PI_SUBAGENT_AUTO_EXIT = "1";
				process.env.PI_SUBAGENT_SURFACE = "pane:test";
				const recorder = loadChild();
				const statuses: Array<{ key: string; text: string | undefined }> = [];

				const ctx = extensionContext({
					ui: recordingUi({
						setStatus: (key, text) => {
							statuses.push({ key, text });
						},

						notify: () => {},
					}),
				});

				recorder.emit(agentStartEvent(), ctx);
				recorder.emit(agentEndEvent([assistantMessage("aborted")]), ctx);
				assert.equal(statuses.at(-1)?.key, "pi-subagent-auto-exit");
				assert.equal(statuses.at(-1)?.text, "Auto-exit disabled \u2014 close manually or /auto-exit to re-enable");
			} finally {
				restoreEnv({
					PI_SUBAGENT_SESSION: originalSession,
					PI_SUBAGENT_AUTO_EXIT: originalAutoExit,
					PI_SUBAGENT_SURFACE: originalSurface,
				});
				rmSync(dir, { recursive: true, force: true });
			}
		});

		void it("re-enables auto-exit via /auto-exit command", async () => {
			const dir = createTestDir();
			const sessionFile = join(dir, "child.jsonl");
			writeFileSync(sessionFile, "");

			const originalSession = process.env.PI_SUBAGENT_SESSION;
			const originalAutoExit = process.env.PI_SUBAGENT_AUTO_EXIT;
			const originalSurface = process.env.PI_SUBAGENT_SURFACE;

			try {
				process.env.PI_SUBAGENT_SESSION = sessionFile;
				process.env.PI_SUBAGENT_AUTO_EXIT = "1";
				process.env.PI_SUBAGENT_SURFACE = "pane:test";
				const recorder = loadChild();
				const statuses: Array<{ key: string; text: string | undefined }> = [];
				const notifications: string[] = [];

				// Simulate user interaction that disables auto-exit
				const counter = { shutdowns: 0 };

				const ctx = contextCountingShutdown(counter, {
					setStatus: (key, text) => {
						statuses.push({ key, text });
					},

					notify: (message) => {
						notifications.push(message);
					},
				});

				recorder.emit(agentStartEvent(), ctx);
				recorder.emit(inputEvent("steer"), ctx);

				// Verify /auto-exit command was registered
				const autoExitCommand = recorder.commands.get("auto-exit");
				assert.ok(autoExitCommand, "/auto-exit command should be registered");
				assert.equal(autoExitCommand.description, "Re-enable auto-exit after operator interaction");

				// Run the command handler
				await autoExitCommand.handler(
					"",
					commandContext({
						ui: recordingUi({
							setStatus: (key, text) => {
								statuses.push({ key, text });
							},
							notify: (message) => {
								notifications.push(message);
							},
						}),
					}),
				);

				// Status should be cleared
				assert.equal(statuses.at(-1)?.key, "pi-subagent-auto-exit");
				assert.equal(statuses.at(-1)?.text, undefined);
				// Should notify that auto-exit is re-enabled
				assert.ok(notifications.at(-1)?.includes("re-enabled"), "should notify re-enabled");

				// Now simulate a new turn completing normally
				recorder.emit(agentStartEvent(), ctx);
				// After /auto-exit, agent_end should auto-exit
				recorder.emit(agentEndEvent([assistantMessage("stop")]), ctx);
				await sleep(0);

				assert.equal(counter.shutdowns, 1, "should auto-exit after /auto-exit re-enables it");
				assert.doesNotThrow(() => readFileSync(`${sessionFile}.exit`, "utf8"));
			} finally {
				restoreEnv({
					PI_SUBAGENT_SESSION: originalSession,
					PI_SUBAGENT_AUTO_EXIT: originalAutoExit,
					PI_SUBAGENT_SURFACE: originalSurface,
				});
				rmSync(dir, { recursive: true, force: true });
			}
		});

		void it("writes a done exit sidecar when subagent_done runs", async () => {
			const recorder = loadChild();
			const doneTool = recorder.tools.get("subagent_done");
			assert.ok(doneTool);

			const dir = createTestDir();
			const sessionFile = join(dir, "child.jsonl");
			writeFileSync(sessionFile, "");

			const originalSession = process.env.PI_SUBAGENT_SESSION;

			try {
				process.env.PI_SUBAGENT_SESSION = sessionFile;
				recorder.emit(
					messageEndEvent(assistantMessage("stop", undefined, 17)),
					extensionContext({ getContextUsage: () => ({ tokens: 145_000, contextWindow: 200_000, percent: 72.5 }) }),
				);
				const counter = { shutdowns: 0 };
				await doneTool.execute("tool-2", {}, undefined, undefined, toolContextFixture(counter));
				await sleep(0);

				assert.equal(counter.shutdowns, 1);
				assert.deepEqual(JSON.parse(readFileSync(`${sessionFile}.exit`, "utf8")), {
					type: "done",
					outputTokens: 17,
					contextTokens: 145_000,
					contextWindow: 200_000,
				});
			} finally {
				restoreEnv({ PI_SUBAGENT_SESSION: originalSession });
				rmSync(dir, { recursive: true, force: true });
			}
		});
	});

	void describe("APPEND_SYSTEM inheritance", () => {
		void it("adds pi-subagents child prompt text to the structured addendum without forcing the prompt", async () => {
			const original = process.env.PI_SUBAGENT_APPEND_SYSTEM_PROMPT;
			process.env.PI_SUBAGENT_APPEND_SYSTEM_PROMPT = "Reviewer identity.\n\nChild boundary instructions.";

			try {
				const event = beforeAgentStartEvent("Rendered by Pi from the options.", {
					appendSystemPrompt: "Native APPEND_SYSTEM.",
				});

				const results = await loadChild().emitAndCollect(event, extensionContext());

				assert.deepEqual(results, [undefined], "Pi renders the prompt; the child returns no forced prompt");
				assert.equal(
					event.systemPromptOptions.appendSystemPrompt,
					"Native APPEND_SYSTEM.\n\nReviewer identity.\n\nChild boundary instructions.",
				);

				const withoutNative = beforeAgentStartEvent("Rendered by Pi from the options.");
				await loadChild().emitAndCollect(withoutNative, extensionContext());
				assert.equal(
					withoutNative.systemPromptOptions.appendSystemPrompt,
					"Reviewer identity.\n\nChild boundary instructions.",
				);
			} finally {
				restoreEnv({ PI_SUBAGENT_APPEND_SYSTEM_PROMPT: original });
			}
		});

		void it("appends pi-subagents child prompt text to a pre-assembled Pi < 0.86 prompt", async () => {
			const original = process.env.PI_SUBAGENT_APPEND_SYSTEM_PROMPT;
			process.env.PI_SUBAGENT_APPEND_SYSTEM_PROMPT = "Reviewer identity.\n\nChild boundary instructions.";

			try {
				const recorder = loadChild();

				const results = await recorder.emitAndCollect(
					legacyBeforeAgentStartEvent("Pi default.\n\nNative APPEND_SYSTEM.", {
						appendSystemPrompt: "Native APPEND_SYSTEM.",
					}),
					extensionContext(),
				);

				const result = results.at(-1);

				assert.equal(
					result && "systemPrompt" in result ? result.systemPrompt : undefined,
					"Pi default.\n\nNative APPEND_SYSTEM.\n\nReviewer identity.\n\nChild boundary instructions.",
				);
			} finally {
				restoreEnv({ PI_SUBAGENT_APPEND_SYSTEM_PROMPT: original });
			}
		});
	});

	void describe("set_tab_title registration", () => {
		void it("registers every child protocol tool as model-only", () => {
			const original = process.env.PI_SUBAGENT_AUTO_EXIT;
			delete process.env.PI_SUBAGENT_AUTO_EXIT;

			try {
				const tools = loadChildTools({ setTabTitle: "1" }).tools;
				assert.deepEqual([...tools.keys()].toSorted(), ["caller_ping", "set_tab_title", "subagent_done"]);

				for (const [name, tool] of tools) assert.equal(tool.exposure, "model-only", `${name} exposure`);
			} finally {
				restoreEnv({ PI_SUBAGENT_AUTO_EXIT: original });
			}
		});

		void it("registers set_tab_title when PI_SUBAGENT_ENABLE_SET_TAB_TITLE is enabled", () => {
			const tools = loadChildTools({ setTabTitle: "1" }).tools;
			assert.ok(tools.has("set_tab_title"), "child extension should register set_tab_title");
			const tool = tools.get("set_tab_title");
			assert.equal(tool?.label, "Set Tab Title");
		});

		void it("does not register set_tab_title when the opt-in is disabled", () => {
			const tools = loadChildTools({}).tools;
			assert.equal(tools.has("set_tab_title"), false);
		});

		void it("does not register set_tab_title when the agent denies it", () => {
			const tools = loadChildTools({ setTabTitle: "1", denyTools: "set_tab_title" }).tools;
			assert.equal(tools.has("set_tab_title"), false);
		});
	});
});

void describe("session_start subagent widget label", () => {
	void it("renders the plain agent name at full width", () => {
		const originalName = process.env.PI_SUBAGENT_NAME;
		const originalAgent = process.env.PI_SUBAGENT_AGENT;
		process.env.PI_SUBAGENT_NAME = "night-scout";
		process.env.PI_SUBAGENT_AGENT = "scout-agent";

		try {
			const recorder = loadChild();
			const ui = recordingUi();
			const ctx = extensionContext({ ui });
			recorder.emit(sessionStartEvent(), ctx);
			const widget = ui.widgets.find((entry) => entry.key === "subagent-tools");

			assert.ok(widget);

			// The test registers a custom widget factory, never a bare string[].
			const factory = widget.content;

			if (!factory || Array.isArray(factory)) throw new Error("expected a custom widget factory");

			const tui = new FixtureTui(80, 24);
			const theme = rendererTheme();
			const [line] = factory(tui, theme).render(80);

			assert.match(stripAnsi(line), /night-scout/);
			assert.match(stripAnsi(line), /scout-agent/);
		} finally {
			restoreEnv({ PI_SUBAGENT_NAME: originalName, PI_SUBAGENT_AGENT: originalAgent });
		}
	});

	void it("renders only the name when the launch names no agent definition", () => {
		const originalName = process.env.PI_SUBAGENT_NAME;
		const originalAgent = process.env.PI_SUBAGENT_AGENT;
		process.env.PI_SUBAGENT_NAME = "night-scout";
		delete process.env.PI_SUBAGENT_AGENT;

		try {
			const recorder = loadChild();
			const ui = recordingUi();
			recorder.emit(sessionStartEvent(), extensionContext({ ui }));
			const factory = ui.widgets.find((entry) => entry.key === "subagent-tools")?.content;

			if (!factory || Array.isArray(factory)) throw new Error("expected a custom widget factory");

			const [line] = factory(new FixtureTui(80, 24), rendererTheme()).render(80);
			const text = stripAnsi(line);

			assert.match(text, /night-scout/);
			assert.doesNotMatch(text, /\(|\)|undefined/);
		} finally {
			restoreEnv({ PI_SUBAGENT_NAME: originalName, PI_SUBAGENT_AGENT: originalAgent });
		}
	});

	void it("truncates the label with an ellipsis on narrow terminals", () => {
		const originalName = process.env.PI_SUBAGENT_NAME;
		const originalAgent = process.env.PI_SUBAGENT_AGENT;
		process.env.PI_SUBAGENT_NAME = "night-scout";
		process.env.PI_SUBAGENT_AGENT = "scout-agent";

		try {
			const recorder = loadChild();
			const ui = recordingUi();
			const ctx = extensionContext({ ui });
			recorder.emit(sessionStartEvent(), ctx);
			const widget = ui.widgets.find((entry) => entry.key === "subagent-tools");

			assert.ok(widget);

			// The test registers a custom widget factory, never a bare string[].
			const factory = widget.content;

			if (!factory || Array.isArray(factory)) throw new Error("expected a custom widget factory");

			const tui = new FixtureTui(12, 24);
			const theme = rendererTheme();
			const [line] = factory(tui, theme).render(80);
			const text = stripAnsi(line);

			assert.match(text, /…/);
			assert.equal(text.replace(/\s+/g, " ").trim().length <= 12, true);
		} finally {
			restoreEnv({ PI_SUBAGENT_NAME: originalName, PI_SUBAGENT_AGENT: originalAgent });
		}
	});
});
