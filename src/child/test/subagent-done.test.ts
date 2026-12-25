import { mock } from "node:test";
import {
	assert,
	createTestDir,
	describe,
	it,
	join,
	readFileSync,
	rmSync,
	writeFileSync,
} from "../../../test/support/index.ts";
import { commandContext, extensionContext, recordingUi, toolContext } from "../../../test/support/extension-context.ts";
import { ExtensionRecorder } from "../../../test/support/extension-recorder.ts";
import {
	getDeniedToolNames,
	shouldAutoExitOnAgentEnd,
	shouldMarkUserTookOver,
	shouldRegisterSubagentDone,
	subagentDoneExtension,
} from "../../../test/support/project.ts";
import {
	agentEndEvent,
	agentStartEvent,
	beforeAgentStartEvent,
	legacyBeforeAgentStartEvent,
	inputEvent,
	messageEndEvent,
	sessionShutdownEvent,
	sessionStartEvent,
} from "../../../test/support/extension-events.ts";
import { assistantMessage, toolResultMessage, userMessage } from "../../../test/support/agent-loop-messages.ts";
import { FixtureTui } from "../../../test/support/tui-stub.ts";
import { RENDERER_THEME_BACKGROUND, RENDERER_THEME_FOREGROUND, rendererTheme } from "../../../test/support/theme.ts";
import { cellsOf, styledCells, truecolorOf } from "../../../test/support/styled-cells.ts";
import { stripAnsi } from "../../../test/support/overlay-harness.ts";
import { Theme } from "@earendil-works/pi-coding-agent";
import { visibleWidth } from "@earendil-works/pi-tui";
import { SUBAGENT_ROLE_NOTE } from "../child-system-prompt.ts";

function loadChild() {
	const recorder = new ExtensionRecorder();
	subagentDoneExtension(recorder.api);

	return recorder;
}

function toolContextFixture(counter: { shutdowns: number }) {
	return toolContext({ hasUI: false, cwd: process.cwd(), shutdown: () => counter.shutdowns++ });
}

function contextCountingShutdown(counter: { shutdowns: number }, ui?: Parameters<typeof recordingUi>[0]) {
	return extensionContext({
		ui: recordingUi(ui),
		shutdown: () => {
			counter.shutdowns += 1;
		},
	});
}

function restoreEnv(overrides: Record<string, string | undefined>) {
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
			assert.equal(shouldRegisterSubagentDone(getDeniedToolNames(true, []), false), false);
		});

		void it("respects explicit deny lists", () => {
			assert.equal(shouldRegisterSubagentDone(["subagent_done"], false), false);
		});

		void it("keeps subagent_done for manual-close background agents", () => {
			assert.equal(shouldRegisterSubagentDone([], false), true);
		});

		void it("hides subagent_done for manual-close interactive agents", () => {
			assert.equal(shouldRegisterSubagentDone([], true), false);
		});

		void it("hides subagent_done for auto-exit interactive agents", () => {
			assert.equal(shouldRegisterSubagentDone(getDeniedToolNames(true, []), true), false);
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

	void describe("child outcome sidecars and auto-exit", () => {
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

		void it("keeps auto-exit agents open for streaming follow-ups", async (t) => {
			t.mock.timers.enable({ apis: ["setTimeout"] });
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
				recorder.emit(agentStartEvent(), ctx);
				recorder.emit(agentEndEvent([assistantMessage("stop")]), ctx);
				recorder.emit({ type: "agent_settled", aborted: false }, ctx);
				t.mock.timers.tick(0);

				assert.equal(counter.shutdowns, 0);
				assert.throws(() => readFileSync(`${sessionFile}.exit`, "utf8"));
			} finally {
				restoreEnv({ PI_SUBAGENT_SESSION: originalSession, PI_SUBAGENT_AUTO_EXIT: originalAutoExit });
				rmSync(dir, { recursive: true, force: true });
			}
		});

		void it("keeps auto-exit agents open after Escape then steer", async (t) => {
			t.mock.timers.enable({ apis: ["setTimeout"] });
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
				recorder.emit(agentStartEvent(), ctx);

				recorder.emit(agentEndEvent([assistantMessage("aborted")]), ctx);
				assert.equal(counter.shutdowns, 0, "aborted turn should not shutdown");

				recorder.emit(inputEvent("steer"), ctx);

				recorder.emit(agentStartEvent(), ctx);

				recorder.emit(agentEndEvent([assistantMessage("stop")]), ctx);
				recorder.emit({ type: "agent_settled", aborted: false }, ctx);
				t.mock.timers.tick(0);

				assert.equal(counter.shutdowns, 0, "should not auto-exit after user interaction");
				assert.throws(() => readFileSync(`${sessionFile}.exit`, "utf8"));
			} finally {
				restoreEnv({ PI_SUBAGENT_SESSION: originalSession, PI_SUBAGENT_AUTO_EXIT: originalAutoExit });
				rmSync(dir, { recursive: true, force: true });
			}
		});

		void it("keeps interactive auto-exit agents open after Escape alone", async (t) => {
			t.mock.timers.enable({ apis: ["setTimeout"] });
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
				recorder.emit(agentStartEvent(), ctx);

				recorder.emit(agentEndEvent([assistantMessage("aborted")]), ctx);
				assert.equal(counter.shutdowns, 0, "aborted turn should not shutdown");

				recorder.emit(agentStartEvent(), ctx);

				recorder.emit(agentEndEvent([assistantMessage("stop")]), ctx);
				recorder.emit({ type: "agent_settled", aborted: false }, ctx);
				t.mock.timers.tick(0);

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

		void it("re-enables auto-exit via /auto-exit command", async (t) => {
			t.mock.timers.enable({ apis: ["setTimeout"] });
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

				const autoExitCommand = recorder.commands.get("auto-exit");
				assert.ok(autoExitCommand, "/auto-exit command should be registered");
				assert.equal(autoExitCommand.description, "Re-enable auto-exit after operator interaction");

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

				assert.equal(statuses.at(-1)?.key, "pi-subagent-auto-exit");
				assert.equal(statuses.at(-1)?.text, undefined);
				assert.ok(notifications.at(-1)?.includes("re-enabled"), "should notify re-enabled");

				recorder.emit(agentStartEvent(), ctx);
				recorder.emit(agentEndEvent([assistantMessage("stop")]), ctx);
				assert.throws(() => readFileSync(`${sessionFile}.exit`, "utf8"));
				recorder.emit({ type: "agent_settled", aborted: false }, ctx);
				t.mock.timers.tick(0);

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

		void it("writes a done exit sidecar when subagent_done runs", async (t) => {
			t.mock.timers.enable({ apis: ["setTimeout"] });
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
				t.mock.timers.tick(0);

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

		void it("appends pi-subagents child prompt text, then the role note, to a pre-assembled Pi < 0.86 prompt", async () => {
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
					`Pi default.\n\nNative APPEND_SYSTEM.\n\nReviewer identity.\n\nChild boundary instructions.\n\n${SUBAGENT_ROLE_NOTE}`,
				);
			} finally {
				restoreEnv({ PI_SUBAGENT_APPEND_SYSTEM_PROMPT: original });
			}
		});
	});

	void it("registers every child protocol tool as model-only", () => {
		const original = process.env.PI_SUBAGENT_AUTO_EXIT;
		delete process.env.PI_SUBAGENT_AUTO_EXIT;

		try {
			const tools = loadChild().tools;
			assert.deepEqual([...tools.keys()].toSorted(), ["subagent_done"]);

			for (const [name, tool] of tools) assert.equal(tool.exposure, "model-only", `${name} exposure`);
		} finally {
			restoreEnv({ PI_SUBAGENT_AUTO_EXIT: original });
		}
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

function renderIdentity(
	name: string,
	agent: string | undefined,
	columns: number,
	width: number,
	theme: Theme = rendererTheme(),
) {
	const originalName = process.env.PI_SUBAGENT_NAME;
	const originalAgent = process.env.PI_SUBAGENT_AGENT;
	process.env.PI_SUBAGENT_NAME = name;

	if (agent === undefined) delete process.env.PI_SUBAGENT_AGENT;
	else process.env.PI_SUBAGENT_AGENT = agent;

	try {
		const recorder = loadChild();
		const ui = recordingUi();
		recorder.emit(sessionStartEvent(), extensionContext({ ui }));
		const factory = ui.widgets.find((entry) => entry.key === "subagent-tools")?.content;

		if (!factory || Array.isArray(factory)) throw new Error("expected a custom widget factory");

		return factory(new FixtureTui(columns, 24), theme).render(width);
	} finally {
		restoreEnv({ PI_SUBAGENT_NAME: originalName, PI_SUBAGENT_AGENT: originalAgent });
	}
}

function shownAt(columns: number) {
	return renderIdentity("night-scout", "scout-agent", columns, 80).map(stripAnsi);
}

void describe("session_start subagent pane identity line (DESIGN.md Components: Current pane)", () => {
	void it("shows This pane: name · role one cell in, accent prefix, bold text name, regular text role", () => {
		const theme = new Theme(
			{ ...RENDERER_THEME_FOREGROUND, accent: "#d0b050", text: "#e0e0e0" },
			RENDERER_THEME_BACKGROUND,
			"truecolor",
		);

		const accent = truecolorOf(theme.getFgAnsi("accent"));
		const text = truecolorOf(theme.getFgAnsi("text"));
		const [line = ""] = renderIdentity("night-scout", "scout-agent", 80, 80, theme);

		assert.deepEqual(
			styledCells(line),
			cellsOf([
				[" ", undefined],
				["This pane:", accent],
				[" ", undefined],
				["night-scout", text, true],
				[" · scout-agent", text],
			]),
		);
	});

	void it("shows no separator when the launch names no role", () => {
		const lines = renderIdentity("night-scout", undefined, 80, 80);

		assert.deepEqual(lines.map(stripAnsi), [" This pane: night-scout"]);
	});

	void it("omits separator and role together once the full line no longer fits with its one-cell insets", () => {
		assert.deepEqual(renderIdentity("night-scout", "scout-agent", 38, 80).map(stripAnsi), [
			" This pane: night-scout · scout-agent",
		]);
		assert.deepEqual(renderIdentity("night-scout", "scout-agent", 37, 80).map(stripAnsi), [" This pane: night-scout"]);
	});

	void it("drops the prefix before cutting the name, then cuts the name with an ellipsis", () => {
		assert.deepEqual(shownAt(24), [" This pane: night-scout"]);
		assert.deepEqual(shownAt(23), [" night-scout"]);
		assert.deepEqual(shownAt(13), [" night-scout"]);
		assert.deepEqual(shownAt(12), [" night-sco…"]);
		assert.deepEqual(shownAt(3), [" …"]);
	});

	void it("fits the lesser of the render width and the terminal columns", () => {
		assert.deepEqual(renderIdentity("night-scout", "scout-agent", 80, 30).map(stripAnsi), [" This pane: night-scout"]);
		assert.deepEqual(renderIdentity("night-scout", "scout-agent", 30, 80).map(stripAnsi), [" This pane: night-scout"]);
	});

	void it("never exceeds the smaller width, keeping one cell free on the right, for wide role text too", () => {
		for (const agent of ["scout-agent", "研究者", "🔬-scout", "a\t\t\tb", "line\nbreak", undefined]) {
			for (let columns = 1; columns <= 50; columns++) {
				for (const width of [columns, columns + 7, Math.max(1, columns - 5)]) {
					const limit = Math.min(columns, width);
					const lines = renderIdentity("night-scout", agent, columns, width);

					for (const line of lines) {
						assert.ok(
							visibleWidth(line) <= Math.max(0, limit - 1),
							`${JSON.stringify(stripAnsi(line))} at ${limit} for ${String(agent)}`,
						);
					}
				}
			}
		}
	});

	void it("shows tabs, newlines and control characters of a name or role as one line of plain text", () => {
		assert.deepEqual(renderIdentity("night\tscout", "a\t\t\tb", 80, 80).map(stripAnsi), [
			" This pane: night scout · a b",
		]);
		assert.deepEqual(renderIdentity("night-scout", "\u001b[2Jred\u0007", 80, 80).map(stripAnsi), [
			" This pane: night-scout · \\u001b[2Jred\\u0007",
		]);
	});

	void it("keeps a wide role whole when it fits, measured in cells", () => {
		assert.deepEqual(renderIdentity("night-scout", "研究者", 33, 80).map(stripAnsi), [
			" This pane: night-scout · 研究者",
		]);
		assert.deepEqual(renderIdentity("night-scout", "研究者", 32, 80).map(stripAnsi), [" This pane: night-scout"]);
	});
});
