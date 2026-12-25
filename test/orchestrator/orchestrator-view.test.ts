import { SessionManager } from "@earendil-works/pi-coding-agent";
import { rmSync } from "node:fs";
import { visibleWidth } from "@earendil-works/pi-tui";

import type { OrchestratorController, OrchestratorSnapshot } from "../../src/orchestrator/orchestrator-controller.ts";
import { readOrchestratorSessionState } from "../../src/orchestrator/orchestrator-state.ts";
import {
	type OverlayRuntime,
	SubagentsOverlay,
	type SubagentsOverlayResult,
} from "../../src/manager/subagents-overlay.ts";
import { renderOrchestrator } from "../../src/orchestrator/orchestrator-view.ts";
import { registerSubagentsView } from "../../src/manager/subagents-view.ts";
import { sessionShutdownEvent } from "../support/extension-events.ts";
import { assert, createTestDir, it, describe, FixtureTui } from "../support/index.ts";
import {
	commandContext,
	customMounted,
	extensionContext,
	recordingUi,
	customResolving,
	type ExtensionContextOverrides,
} from "../support/extension-context.ts";
import { ExtensionRecorder } from "../support/extension-recorder.ts";

type SnapshotOverrides = Partial<OrchestratorSnapshot>;

const baseSnapshot: OrchestratorSnapshot = {
	currentMode: false,
	savedGlobalDefault: false,
	effectiveGlobalDefault: false,
	effectiveGlobalDefaultSource: "file",
	normalActiveTools: ["read", "subagent"],
	runningSubagents: 0,
	parentIdle: true,
	blockedReason: null,
};

interface OrchestratorCalls {
	setMode: boolean[];
	saveGlobalDefault: boolean[];
}

function orchestratorController(
	calls: OrchestratorCalls,
	snapshotBox: { current: OrchestratorSnapshot },
	saveGlobalDefaultError?: string,
) {
	return {
		isEnabled: () => snapshotBox.current.currentMode,
		getSnapshot: () => snapshotBox.current,
		setMode(enabled: boolean) {
			calls.setMode.push(enabled);
			snapshotBox.current = { ...snapshotBox.current, currentMode: enabled, blockedReason: null };

			return { ok: true };
		},
		saveGlobalDefault(enabled: boolean) {
			calls.saveGlobalDefault.push(enabled);

			if (saveGlobalDefaultError) {
				snapshotBox.current = { ...snapshotBox.current, persistenceError: saveGlobalDefaultError };

				return { ok: false, error: saveGlobalDefaultError };
			}

			snapshotBox.current = {
				...snapshotBox.current,
				savedGlobalDefault: enabled,
				effectiveGlobalDefault:
					snapshotBox.current.effectiveGlobalDefaultSource === "env"
						? snapshotBox.current.effectiveGlobalDefault
						: enabled,
			};

			return { ok: true };
		},
		handleSessionStart() {},
		handleSessionTree() {},
		handleSessionShutdown() {},
		beforeAgentStart() {
			return undefined;
		},
		handleToolCall() {
			return undefined;
		},
	} satisfies OrchestratorController;
}

function createRuntime(overrides: SnapshotOverrides = {}, saveGlobalDefaultError?: string) {
	const calls: OrchestratorCalls = { setMode: [], saveGlobalDefault: [] };
	const snapshotBox = { current: { ...baseSnapshot, ...overrides } satisfies OrchestratorSnapshot };
	const recorder = new ExtensionRecorder();

	const runtime: OverlayRuntime = {
		pi: recorder.api,
		isMuxAvailable: () => false,
		isHerdrAppSetup: () => false,
		watchBackgroundSubagent: async () => ({ name: "", task: "", summary: "", exitCode: 0, elapsed: 0 }),
		watchSubagent: async () => ({ name: "", task: "", summary: "", exitCode: 0, elapsed: 0 }),
		startWidgetRefresh: () => {},
		getContextWindow: () => undefined,
		runningSubagents: new Map(),
		wireSubagentSteerBack: () => {},
		orchestrator: orchestratorController(calls, snapshotBox, saveGlobalDefaultError),
	};

	return {
		runtime,
		calls,
		setSnapshot: (next: SnapshotOverrides) => {
			snapshotBox.current = { ...snapshotBox.current, ...next };
		},
	};
}

function createOverlayContext(overrides: ExtensionContextOverrides = {}) {
	return extensionContext({ mode: "tui", hasUI: true, cwd: "/tmp", ...overrides });
}

function createOverlay(overrides: SnapshotOverrides = {}, rows = 18, saveGlobalDefaultError?: string) {
	const { runtime, calls, setSnapshot } = createRuntime(overrides, saveGlobalDefaultError);
	const tui = new FixtureTui(80, rows);

	let result: SubagentsOverlayResult;

	const overlay = new SubagentsOverlay(
		(value) => {
			result = value;
		},
		createOverlayContext(),
		{
			fg: (_tone, text) => text,
			bg: (_color, text) => `[${text}]`,
			bold: (text) => text,
		},
		runtime,
		tui,
	);

	return { overlay, calls, setSnapshot, getResult: () => result };
}

function renderText(overlay: SubagentsOverlay, width = 80) {
	return overlay.render(width).join("\n");
}

function renderBottomViewport(overlay: SubagentsOverlay, width: number, rows: number, piFooterRows = 2) {
	const piFooter = Array.from({ length: piFooterRows }, (_, index) => `Pi footer row ${index + 1}`);

	return [...overlay.render(width), ...piFooter].slice(-rows).join("\n");
}

function openOrchestrator(overlay: SubagentsOverlay) {
	for (let i = 0; i < 3; i++) overlay.handleInput("\x1b[C");
}

void describe("orchestrator overlay", () => {
	void it("keeps the explicit current mode in the visible tab strip above Pi footers", () => {
		for (const [currentMode, mode] of [
			[false, "Off"],
			[true, "On"],
		] as const) {
			for (const [width, rows] of [
				[42, 24],
				[80, 10],
				[18, 24],
			] as const) {
				const { overlay } = createOverlay({ currentMode }, rows);

				try {
					openOrchestrator(overlay);
					const visible = renderBottomViewport(overlay, width, rows);
					const tabLabel = width === 18 ? `Orch. ${mode}` : `Orchestrator: ${mode}`;
					assert.ok(visible.includes(tabLabel), visible);
				} finally {
					overlay.dispose();
				}
			}
		}
	});

	void it("adds Orchestrator after the existing tabs and renders the current session state", () => {
		const { overlay } = createOverlay();

		try {
			openOrchestrator(overlay);
			const text = renderText(overlay);
			assert.match(text, /Orchestrator/);
			assert.match(text, /Current session: Off/);
			assert.match(text, /Enable in this session/);
			assert.match(text, /Start a fresh orchestrator session/);
			assert.match(text, /keeps conversation\/context/);
			assert.match(text, /Fresh: empty conversation; old session remains available via \/resume/);
			assert.match(text, /delegate-only/i);
		} finally {
			overlay.dispose();
		}
	});

	void it("renders on-state actions and global saved/effective values", () => {
		const { overlay } = createOverlay(
			{
				currentMode: true,
				savedGlobalDefault: true,
				effectiveGlobalDefault: false,
				effectiveGlobalDefaultSource: "env",
			},
			24,
		);

		try {
			openOrchestrator(overlay);
			const text = renderText(overlay);
			assert.match(text, /Current session: On/);
			assert.match(text, /Disable in this session/);
			assert.match(text, /Start a fresh normal session/);
			overlay.handleInput("\x1b[B");
			overlay.handleInput("\x1b[B");
			const defaultText = renderText(overlay);
			assert.match(defaultText, /Global preference/);
			assert.match(defaultText, /Default for new sessions: On/);
			assert.match(defaultText, /saved: On/);
			assert.match(defaultText, /effective: Off/);
			assert.match(defaultText, /PI_ORCHESTRATOR_MODE override/);
		} finally {
			overlay.dispose();
		}
	});

	void it("keeps global default editing available while session changes are blocked", () => {
		const { overlay, calls } = createOverlay({
			blockedReason: "running-subagents",
			runningSubagents: 2,
		});

		try {
			openOrchestrator(overlay);
			const before = renderText(overlay);
			assert.match(before, /wait.*stop|stop.*wait/i);
			overlay.handleInput("\r");
			assert.deepEqual(calls.setMode, []);

			overlay.handleInput("\x1b[B");
			overlay.handleInput("\x1b[B");
			overlay.handleInput("\r");
			assert.deepEqual(calls.saveGlobalDefault, [true]);
		} finally {
			overlay.dispose();
		}
	});

	void it("reopens fresh confirmation after Cancel and rechecks busy state before starting", () => {
		const { overlay, setSnapshot, getResult } = createOverlay();

		try {
			openOrchestrator(overlay);
			overlay.handleInput("\x1b[B");
			overlay.handleInput("\r");
			assert.match(renderText(overlay), /\[ Cancel \]/);

			overlay.handleInput("\r");
			assert.equal(getResult(), undefined);
			assert.match(renderText(overlay), /Start a fresh orchestrator session/);

			overlay.handleInput("\r");
			assert.match(renderText(overlay), /\[ Cancel \]/);
			setSnapshot({ blockedReason: "parent-busy", parentIdle: false });
			overlay.handleInput("\x1b[C");
			assert.match(renderText(overlay), /\[ Start \]/);
			overlay.handleInput("\r");
			assert.equal(getResult(), undefined);
			assert.match(renderText(overlay), /the parent is busy; wait or stop/);
		} finally {
			overlay.dispose();
		}
	});

	void it("confirms fresh sessions in both directions only after Start is selected", () => {
		const off = createOverlay();

		try {
			openOrchestrator(off.overlay);
			off.overlay.handleInput("\x1b[B");
			off.overlay.handleInput("\r");
			off.overlay.handleInput("\x1b[C");
			off.overlay.handleInput("\r");
			assert.deepEqual(off.getResult(), {
				kind: "fresh-session",
				targetMode: true,
			});
		} finally {
			off.overlay.dispose();
		}

		const on = createOverlay({ currentMode: true });

		try {
			openOrchestrator(on.overlay);
			on.overlay.handleInput("\x1b[B");
			on.overlay.handleInput("\r");
			assert.match(renderText(on.overlay), /Start a fresh normal session/);
			on.overlay.handleInput("\x1b[C");
			on.overlay.handleInput("\r");
			assert.deepEqual(on.getResult(), {
				kind: "fresh-session",
				targetMode: false,
			});
		} finally {
			on.overlay.dispose();
		}
	});

	void it("reflows and scrolls the action list at narrow widths", () => {
		const { overlay } = createOverlay({
			currentMode: true,
			runningSubagents: 3,
			blockedReason: "running-subagents",
		});

		try {
			openOrchestrator(overlay);

			for (let i = 0; i < 4; i++) overlay.handleInput("\x1b[B");
			const lines = overlay.render(24);
			assert.ok(
				lines.every((line) => visibleWidth(line) <= 24),
				lines.join("\n"),
			);
			assert.match(lines.join("\n"), /Orchestrator/);
			assert.match(lines.join("\n"), /Current session/);
			assert.match(lines.join("\n"), /children|Blocked/);
			assert.match(lines.join("\n"), /Enter select/);
			assert.match(lines.join("\n"), /Esc close/);
		} finally {
			overlay.dispose();
		}
	});

	void it("says why session changes are blocked, in the wording that fits each width and a short terminal", () => {
		const cases = [
			{
				reason: "running-subagents",
				narrow: "Busy: children",
				mid: "Blocked: children running; wait or stop.",
				wide: "Session changes unavailable: children are running; wait or stop explicitly.",
				short: "Current session: Off · chi",
			},
			{
				reason: "parent-busy",
				narrow: "Busy: parent",
				mid: "Blocked: parent busy; wait or stop.",
				wide: "Session changes unavailable: the parent is busy; wait or stop explicitly.",
				short: "Current session: Off · par",
			},
			{
				reason: "pending-messages",
				narrow: "Queued messages",
				mid: "Blocked: pending messages; wait or stop.",
				wide: "Session changes unavailable: pending messages are queued; wait or stop explicitly.",
				short: "Current session: Off · mes",
			},
			{
				reason: "child-session",
				narrow: "Child session",
				mid: "Blocked: child session; parent/global controls unavailable.",
				wide: "Orchestrator controls unavailable: this is a child session; child sessions cannot change parent or global orchestration.",
				short: "Current session: Off · chi",
			},
		] as const;

		const plainTheme = { fg: (_tone: string, text: string) => text, bg: (_color: string, text: string) => text };

		for (const { reason, narrow, mid, wide, short } of cases) {
			const shown = (width: number, height: number) =>
				renderOrchestrator({ ...baseSnapshot, blockedReason: reason }, 0, 0, plainTheme, width, height)
					.lines.map((line) => line.trim())
					.join(" ");

			assert.ok(shown(18, 24).includes(narrow), shown(18, 24));
			assert.ok(shown(39, 24).includes(mid), shown(39, 24));
			assert.ok(shown(80, 24).includes(wide), shown(80, 24));
			assert.ok(shown(31, 4).startsWith(short), shown(31, 4));
		}
	});

	void it("keeps a selected action label visible when a compact body scrolls", () => {
		const selectedIndex = 1;

		const { lines } = renderOrchestrator(
			baseSnapshot,
			selectedIndex,
			0,
			{
				fg: (_tone, text) => text,
				bg: (_color, text) => `[${text}]`,
			},
			80,
			2,
		);

		const selectedLine = lines.find((line) => line.startsWith("["));
		assert.match(selectedLine ?? "", /Start a fresh orchestrator session/);
	});

	void it("keeps global-save errors accessible after keyboard activation while busy", () => {
		const error = `Could not write pi-subagents.json: ${"detail ".repeat(24)}error-tail`;

		const { overlay, calls } = createOverlay({ blockedReason: "running-subagents", runningSubagents: 2 }, 24, error);

		try {
			openOrchestrator(overlay);
			overlay.handleInput("\x1b[B");
			overlay.handleInput("\x1b[B");
			overlay.handleInput("\r");
			const text = renderText(overlay);
			assert.deepEqual(calls.saveGlobalDefault, [true]);
			assert.match(text, /Current session: Off/);
			assert.match(text, /children are running|Blocked: children running/);
			assert.match(text, /error-tail/);
		} finally {
			overlay.dispose();
		}
	});

	void it("fits fresh-session confirmation into a short terminal", () => {
		const { overlay } = createOverlay({}, 10);

		try {
			openOrchestrator(overlay);
			overlay.handleInput("\x1b[B");
			overlay.handleInput("\r");
			const lines = overlay.render(80);
			const text = lines.join("\n");
			assert.equal(lines.length, 10);
			assert.match(text, /fresh orchestrator session/i);
			assert.match(text, /Cancel/);
			assert.match(text, /Start/);
		} finally {
			overlay.dispose();
		}
	});

	void it("hides the orchestration tab for child sessions", () => {
		const { overlay } = createOverlay({
			blockedReason: "child-session",
		});

		try {
			openOrchestrator(overlay);
			assert.doesNotMatch(renderText(overlay), /Current session:|delegate-only/);
		} finally {
			overlay.dispose();
		}
	});
});

void describe("subagents command bridge", () => {
	void it("uses existing command dispatch for Alt+S without starting a model turn", async () => {
		const { runtime } = createRuntime();
		const recorder = new ExtensionRecorder();
		registerSubagentsView(recorder.api, runtime);
		const shortcut = recorder.shortcuts.get("alt+s");
		assert.ok(shortcut, "alt+s shortcut must be registered");

		await shortcut.handler(extensionContext());
		assert.deepEqual(recorder.sentUserMessages, [{ content: "/subagents", options: { expandPromptTemplates: true } }]);
	});

	void it("keeps command open idempotent while Alt+S closes the mounted overlay", async () => {
		const { runtime } = createRuntime();
		const recorder = new ExtensionRecorder();
		registerSubagentsView(recorder.api, runtime);
		const command = recorder.commands.get("subagents");
		assert.ok(command);
		const shortcut = recorder.shortcuts.get("alt+s");
		assert.ok(shortcut);

		const results: unknown[] = [];
		const mount = customMounted(results);
		const ctx = commandContext({ ui: recordingUi({ custom: mount }) });

		const first = command.handler("", ctx);
		await Promise.resolve();
		assert.equal(ctx.ui.customRequests.length, 1);
		const second = command.handler("", ctx);
		await second;
		assert.equal(ctx.ui.customRequests.length, 1);
		assert.deepEqual(results, []);

		await shortcut.handler(extensionContext());
		await first;
		assert.deepEqual(results, [null]);
		assert.deepEqual(recorder.sentUserMessages, []);

		const third = command.handler("", ctx);
		await Promise.resolve();
		assert.equal(ctx.ui.customRequests.length, 2);
		await recorder.emitAndCollect(sessionShutdownEvent(), extensionContext());
		await third;
		assert.deepEqual(results, [null, null]);
		mount.dispose();
	});

	void it("does not let a stale overlay completion clear a newer manager", async () => {
		const { runtime } = createRuntime();
		const recorder = new ExtensionRecorder();
		registerSubagentsView(recorder.api, runtime);
		const command = recorder.commands.get("subagents");
		assert.ok(command);

		const results: unknown[] = [];
		const mount = customMounted(results);
		const ctx = commandContext({ ui: recordingUi({ custom: mount }) });

		const first = command.handler("", ctx);
		await Promise.resolve();
		assert.equal(ctx.ui.customRequests.length, 1);
		recorder.emit(sessionShutdownEvent(), extensionContext());

		const second = command.handler("", ctx);
		await first;
		await Promise.resolve();
		assert.equal(ctx.ui.customRequests.length, 2);

		const third = command.handler("", ctx);
		await third;
		assert.equal(ctx.ui.customRequests.length, 2);

		await recorder.emitAndCollect(sessionShutdownEvent(), extensionContext());
		await Promise.all([first, second]);
		assert.deepEqual(results, [null, null]);
		mount.dispose();
	});

	void it("refuses a fresh session when the parent got busy or is a child session by the time the overlay closed", async () => {
		const cases = [
			{
				blockedReason: "parent-busy" as const,
				parentIdle: false,
				message: /parent.*busy|wait/i,
			},
			{
				blockedReason: "child-session" as const,
				message: /child session|parent.*global/i,
			},
		];

		const run = async (blocked: (typeof cases)[number]) => {
			const { runtime, setSnapshot } = createRuntime();
			const recorder = new ExtensionRecorder();
			registerSubagentsView(recorder.api, runtime);
			const command = recorder.commands.get("subagents");
			assert.ok(command);
			let newSessionCalls = 0;
			const notifications: string[] = [];

			const requestFreshSession = customResolving({ kind: "fresh-session", targetMode: true });

			const ui = recordingUi({
				notify: (message) => {
					notifications.push(message);
				},
				custom: async () => {
					setSnapshot(blocked);

					return requestFreshSession();
				},
			});

			await command.handler(
				"",
				commandContext({
					ui,
					newSession: async () => {
						newSessionCalls++;

						return { cancelled: false };
					},
				}),
			);
			assert.equal(newSessionCalls, 0);
			assert.ok(
				notifications.some((message) => blocked.message.test(message)),
				notifications.join("\n"),
			);
		};

		await Promise.all(cases.map(run));
	});

	void it("writes the requested mode into a real fresh session before replacement", async () => {
		const dir = createTestDir();
		const oldSession = SessionManager.create(dir, dir);
		const { runtime } = createRuntime();
		const recorder = new ExtensionRecorder();
		registerSubagentsView(recorder.api, runtime);
		const command = recorder.commands.get("subagents");
		assert.ok(command);

		let newSessionOptions:
			| {
					parentSession?: string;
					setup?: (session: SessionManager) => Promise<void> | void;
			  }
			| undefined;

		let freshSession: SessionManager | undefined;
		await command.handler(
			"",
			commandContext({
				cwd: dir,
				sessionManager: oldSession,
				ui: recordingUi({
					custom: customResolving({ kind: "fresh-session", targetMode: true }),
				}),
				newSession: async (options) => {
					newSessionOptions = options ?? undefined;
					freshSession = SessionManager.create(dir, dir, {
						parentSession: options?.parentSession,
					});
					await options?.setup?.(freshSession);

					return { cancelled: false };
				},
			}),
		);

		assert.equal(newSessionOptions?.parentSession, oldSession.getSessionFile());
		assert.ok(freshSession);
		assert.equal(freshSession.getHeader()?.parentSession, oldSession.getSessionFile());
		assert.equal(readOrchestratorSessionState(freshSession.getBranch())?.enabled, true);
	});
});

void describe("fresh-session failure reporting", () => {
	void it("reports newSession failures with the target-mode wording", async () => {
		const dir = createTestDir();
		const oldSession = SessionManager.create(dir, dir);
		const { runtime } = createRuntime();
		const recorder = new ExtensionRecorder();
		registerSubagentsView(recorder.api, runtime);
		const command = recorder.commands.get("subagents");
		assert.ok(command);

		try {
			const runCase = async (targetMode: boolean) => {
				const ctx = commandContext({
					cwd: dir,
					sessionManager: oldSession,
					ui: recordingUi({ custom: customResolving({ kind: "fresh-session", targetMode }) }),
					newSession: async () => {
						throw new Error("boom");
					},
				});

				await command.handler("", ctx);

				const messages = ctx.ui.notifications.map((entry) => entry.message).join("\n");
				const wording = targetMode ? "orchestrator" : "normal";

				assert.match(messages, new RegExp(`Could not start a fresh ${wording} session: boom`));
			};

			await runCase(true);
			await runCase(false);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});
});

void describe("orchestrator tab keys", () => {
	void it("cancels the fresh-session confirmation with n and Escape, ignores unbound keys, and moves the focus with the arrows and y", () => {
		const off = createOverlay();

		try {
			openOrchestrator(off.overlay);
			off.overlay.handleInput("\x1b[B");
			off.overlay.handleInput("\r");
			assert.match(renderText(off.overlay), /\[ Cancel \]/);

			off.overlay.handleInput("n");
			assert.match(renderText(off.overlay), /Session actions/);

			off.overlay.handleInput("\r");
			off.overlay.handleInput("x");
			assert.match(renderText(off.overlay), /\[ Cancel \]/);

			off.overlay.handleInput("\x1b");
			assert.match(renderText(off.overlay), /Session actions/);

			off.overlay.handleInput("\r");

			for (const [key, focused] of [
				["\x1b[B", "Start"],
				["\x1b[A", "Cancel"],
				["\x1b[C", "Start"],
				["\x1b[D", "Cancel"],
				["y", "Start"],
			] as const) {
				off.overlay.handleInput(key);
				assert.ok(renderText(off.overlay).includes(`[ ${focused} ]`), `${JSON.stringify(key)} focuses ${focused}`);
			}

			off.overlay.handleInput("\r");
			assert.deepEqual(off.getResult(), { kind: "fresh-session", targetMode: true });
		} finally {
			off.overlay.dispose();
		}
	});

	void it("moves the selected action with up and down, stopping at the first", () => {
		const { overlay } = createOverlay();
		const selected = () => overlay.render(80).find((line) => line.startsWith("["));

		try {
			openOrchestrator(overlay);
			assert.match(selected() ?? "", /Enable in this session/);
			overlay.handleInput("\x1b[A");
			assert.match(selected() ?? "", /Enable in this session/);
			overlay.handleInput("\x1b[B");
			assert.match(selected() ?? "", /Start a fresh orchestrator session/);
			overlay.handleInput("\x1b[A");
			assert.match(selected() ?? "", /Enable in this session/);
		} finally {
			overlay.dispose();
		}
	});

	void it("leaves the tab with left, comes back with right, and closes the overlay with Escape", () => {
		const { overlay, getResult } = createOverlay();

		try {
			openOrchestrator(overlay);
			overlay.handleInput("\x1b[D");
			assert.doesNotMatch(renderText(overlay), /Delegate-only/);
			overlay.handleInput("\x1b[C");
			assert.match(renderText(overlay), /Delegate-only/);
			overlay.handleInput("\x1b");
			assert.equal(getResult(), null);
		} finally {
			overlay.dispose();
		}
	});
});
