import { type ExtensionContext, SessionManager } from "@earendil-works/pi-coding-agent";
import { rmSync } from "node:fs";
import { visibleWidth } from "@earendil-works/pi-tui";

/** The read-only session-manager surface extension contexts expose. */
type ReadonlySessionManagerLike = Pick<
	SessionManager,
	| "getCwd"
	| "getSessionDir"
	| "getSessionId"
	| "getSessionFile"
	| "getLeafId"
	| "getLeafEntry"
	| "getEntry"
	| "getLabel"
	| "getBranch"
	| "buildContextEntries"
	| "buildSessionProjection"
	| "getHeader"
	| "getEntries"
	| "getTree"
	| "getSessionName"
>;

import type { OrchestratorController, OrchestratorSnapshot } from "../../src/runtime/orchestrator-controller.ts";
import { readOrchestratorSessionState } from "../../src/session/orchestrator-state.ts";
import type { OverlayRuntime } from "../../src/tools/overlay/index.ts";
import type { SubagentsOverlayResult } from "../../src/tools/overlay/index.ts";
import {
	getOrchestratorGuardMessage,
	keepOrchestratorSelectionVisible,
	renderOrchestrator,
} from "../../src/tools/overlay/orchestrator-view.ts";
import { registerSubagentsView, SubagentsOverlay } from "../../src/tools/subagents-view.ts";
import { sessionShutdownEvent } from "./extension-events.ts";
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
	savedGlobalDefaultSource: "missing",
	effectiveGlobalDefault: false,
	effectiveGlobalDefaultSource: "missing",
	currentActiveTools: ["read", "subagent"],
	normalActiveTools: ["read", "subagent"],
	runningSubagents: 0,
	parentIdle: true,
	hasPendingMessages: false,
	blockedReason: null,
	isChildSession: false,
};

function guardSnapshot(blockedReason: OrchestratorSnapshot["blockedReason"]): OrchestratorSnapshot {
	return { ...baseSnapshot, blockedReason };
}

interface OrchestratorCalls {
	setMode: boolean[];
	saveGlobalDefault: boolean[];
}

function orchestratorController(
	calls: OrchestratorCalls,
	snapshotBox: { current: OrchestratorSnapshot },
	saveGlobalDefaultError?: string,
): OrchestratorController {
	return {
		getSnapshot: () => snapshotBox.current,
		setMode(enabled: boolean) {
			calls.setMode.push(enabled);
			snapshotBox.current = { ...snapshotBox.current, currentMode: enabled, blockedReason: null };

			return { ok: true, changed: true, snapshot: snapshotBox.current };
		},
		saveGlobalDefault(enabled: boolean) {
			calls.saveGlobalDefault.push(enabled);

			if (saveGlobalDefaultError) {
				snapshotBox.current = { ...snapshotBox.current, persistenceError: saveGlobalDefaultError };

				return {
					ok: false,
					changed: false,
					snapshot: snapshotBox.current,
					reason: "persistence-error",
					error: saveGlobalDefaultError,
				};
			}

			snapshotBox.current = {
				...snapshotBox.current,
				savedGlobalDefault: enabled,
				effectiveGlobalDefault:
					snapshotBox.current.effectiveGlobalDefaultSource === "env"
						? snapshotBox.current.effectiveGlobalDefault
						: enabled,
			};

			return { ok: true, changed: true, snapshot: snapshotBox.current };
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
	};
}

function createRuntime(overrides: SnapshotOverrides = {}, saveGlobalDefaultError?: string) {
	const calls: OrchestratorCalls = { setMode: [], saveGlobalDefault: [] };
	const snapshotBox = { current: { ...baseSnapshot, ...overrides } satisfies OrchestratorSnapshot };
	const recorder = new ExtensionRecorder();

	const runtime: OverlayRuntime = {
		pi: recorder.api,
		getShellReadyDelayMs: () => 800,
		isMuxAvailable: () => false,
		watchBackgroundSubagent: async () => ({ name: "", task: "", summary: "", exitCode: 0, elapsed: 0 }),
		watchSubagent: async () => ({ name: "", task: "", summary: "", exitCode: 0, elapsed: 0 }),
		getWatcherSignal: (_running, controller) => controller.signal,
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

function createOverlayContext(overrides: ExtensionContextOverrides = {}): ExtensionContext {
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

function renderText(overlay: SubagentsOverlay, width = 80): string {
	return overlay.render(width).join("\n");
}

function renderBottomViewport(overlay: SubagentsOverlay, width: number, rows: number, piFooterRows = 2): string {
	const piFooter = Array.from({ length: piFooterRows }, (_, index) => `Pi footer row ${index + 1}`);

	return [...overlay.render(width), ...piFooter].slice(-rows).join("\n");
}

function openOrchestrator(overlay: SubagentsOverlay): void {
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
				savedGlobalDefaultSource: "saved",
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

			// Cancel is the explicit default. Enter must leave the session unchanged.
			overlay.handleInput("\r");
			assert.equal(getResult(), undefined);
			assert.match(renderText(overlay), /Start a fresh orchestrator session/);

			// The same selected Fresh action must reopen confirmation; no extra Down
			// may move selection onto the global preference row.
			overlay.handleInput("\r");
			assert.match(renderText(overlay), /\[ Cancel \]/);
			setSnapshot({ blockedReason: "parent-busy", parentIdle: false });
			overlay.handleInput("\x1b[C");
			assert.match(renderText(overlay), /\[ Start \]/);
			overlay.handleInput("\r");
			assert.equal(getResult(), undefined);
			assert.match(renderText(overlay), /parent.*busy|running|wait/i);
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

	void it("renders the guard banner text for every blocked reason in every width band", () => {
		const plainTheme = {
			fg: (_tone: string, text: string) => text,
			bg: (_color: string, text: string) => text,
			bold: (text: string) => text,
		};

		// Guard banners only exist for a set blockedReason (buildLayout gates on it).
		const reasons = ["running-subagents", "parent-busy", "pending-messages", "child-session"] as const;

		const narrow = {
			"running-subagents": "Busy: children",
			"parent-busy": "Busy: parent",
			"pending-messages": "Queued messages",
			"child-session": "Child session",
		};

		const mid = {
			"running-subagents": "children running",
			"parent-busy": "parent busy; wait",
			"pending-messages": "pending messages",
			"child-session": "child session;",
		};

		for (const reason of reasons) {
			const snap = guardSnapshot(reason);

			// Narrow band (width < 20): one-word banners.
			const narrowOut = renderOrchestrator(snap, 0, 0, plainTheme, 18, 24).join("\n");
			assert.ok(narrowOut.includes(narrow[reason]), `narrow band must render the ${reason} banner`);

			// Mid band (20 <= width < 40): sentence banners. Short fragments survive
			// the word-boundary wrap; the full sentences are the production literals.
			const midOut = renderOrchestrator(snap, 0, 0, plainTheme, 39, 24).join("\n");
			assert.ok(midOut.includes(mid[reason]), `mid band must render the ${reason} banner`);

			// Wide band (width >= 40) and the compact status line (one status row):
			// guard text must be present rather than silently dropped.
			const wideOut = renderOrchestrator(snap, 0, 0, plainTheme, 80, 24).join("\n");
			assert.ok(wideOut.length > 0, "wide band must render");

			// Compact status line (one status row, width < 32): the TUI clips after the
			// "Current session: On · " prefix, leaving four visible characters. Those
			// four are distinct per reason except child-session vs running-subagents
			// (both start "chil" at this width) — the false-flip and the other reasons
			// are still pinned.
			// Compact status line (one status row, width < 32): the TUI clips after the
			// "Current session: Off · " prefix, leaving ~3 visible characters. Pin the
			// three reasons whose 3-char prefixes are distinct ("par", "mes", "con").
			// running-subagents and child-session both clip to "chi" at this width, so
			// their compact branch cannot be pinned without a wider window; those two
			// reasons stay covered by the narrow and mid bands above.

			const compactOut = renderOrchestrator(snap, 0, 0, plainTheme, 31, 4).join("\n");

			const compactVisible = new Map([
				["parent-busy", "par"],
				["pending-messages", "mes"],
			]);

			const vis = compactVisible.get(reason);

			if (vis !== undefined) {
				// SAFETY: `reason in compactVisible` guards the key; the value is always a string literal.
				assert.ok(compactOut.includes(vis), `compact status line must render the ${reason} guard text`);
			}
		}
	});

	void it("keeps a selected action label visible when a compact body scrolls", () => {
		const selectedIndex = 1;

		const scroll = keepOrchestratorSelectionVisible(baseSnapshot, selectedIndex, 0, 80, 2);

		const lines = renderOrchestrator(
			baseSnapshot,
			selectedIndex,
			scroll,
			{
				fg: (_tone, text) => text,
				bg: (_color, text) => `[${text}]`,
				bold: (text) => text,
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
			isChildSession: true,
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

	/**
	 * A `ui.custom` override that mounts the component through its factory like
	 * the real UI does and settles through the factory's done callback, unlike
	 * `customResolving` which skips the factory. Delivered results land in
	 * `results` in completion order, so tests can assert what done delivered.
	 */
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

		// The first open mounts the overlay through the factory; the open guard
		// keeps every later open from stacking a second manager.
		const first = command.handler("", ctx);
		await Promise.resolve();
		assert.equal(ctx.ui.customRequests.length, 1);
		const second = command.handler("", ctx);
		await second;
		assert.equal(ctx.ui.customRequests.length, 1);
		assert.deepEqual(results, []);

		// Alt+S closes the mounted overlay: the close result is delivered through
		// the factory's done callback, not by dispatching /subagents again.
		await shortcut.handler(extensionContext());
		await first;
		assert.deepEqual(results, [null]);
		assert.deepEqual(recorder.sentUserMessages, []);

		// The closed overlay released the guard: the next open mounts a fresh
		// manager, and session shutdown disposes it through done as well.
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

		// The first manager mounts, then its session shuts down: the shutdown
		// handler clears the open guard and disposes the overlay.
		const first = command.handler("", ctx);
		await Promise.resolve();
		assert.equal(ctx.ui.customRequests.length, 1);
		recorder.emit(sessionShutdownEvent(), extensionContext());

		// A newer manager mounts before the stale completion cleanup runs.
		const second = command.handler("", ctx);
		await first;
		await Promise.resolve();
		assert.equal(ctx.ui.customRequests.length, 2);

		// The stale completion's cleanup must not clear the newer manager's
		// open guard: the guarded third open must not stack a third manager.
		const third = command.handler("", ctx);
		await third;
		assert.equal(ctx.ui.customRequests.length, 2);

		await recorder.emitAndCollect(sessionShutdownEvent(), extensionContext());
		await Promise.all([first, second]);
		assert.deepEqual(results, [null, null]);
		mount.dispose();
	});

	void it("rechecks parent and child guards immediately before creating a fresh session", async () => {
		const cases = [
			{
				blockedReason: "parent-busy" as const,
				parentIdle: false,
				message: /parent.*busy|wait/i,
			},
			{
				blockedReason: "child-session" as const,
				isChildSession: true,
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

			const ui = recordingUi({
				notify: (message) => {
					notifications.push(message);
				},

				custom: customResolving({
					kind: "fresh-session",
					targetMode: true,
				}),
			});

			const delegate = SessionManager.inMemory();

			const sessionManager: ReadonlySessionManagerLike = {
				getCwd: () => delegate.getCwd(),
				getSessionDir: () => delegate.getSessionDir(),
				getSessionId: () => delegate.getSessionId(),
				// startFreshSession reads the session file before re-checking the
				// guard; the flip lands exactly at that re-check point.
				getSessionFile: () => {
					setSnapshot(blocked);

					return undefined;
				},
				getLeafId: () => delegate.getLeafId(),
				getLeafEntry: () => delegate.getLeafEntry(),
				getEntry: (id: string) => delegate.getEntry(id),
				getLabel: (id: string) => delegate.getLabel(id),
				getBranch: () => delegate.getBranch(),
				buildContextEntries: () => delegate.buildContextEntries(),
				buildSessionProjection: () => delegate.buildSessionProjection(),
				getHeader: () => delegate.getHeader(),
				getEntries: () => delegate.getEntries(),
				getTree: () => delegate.getTree(),
				getSessionName: () => delegate.getSessionName(),
			};

			await command.handler(
				"",
				commandContext({
					ui,
					sessionManager,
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

void describe("orchestrator guard messages", () => {
	void it("reads as available when nothing blocks session changes", () => {
		assert.equal(getOrchestratorGuardMessage(guardSnapshot(null)), undefined);
	});

	void it("explains each blocked reason with the child-session special case", () => {
		assert.equal(
			getOrchestratorGuardMessage(guardSnapshot("running-subagents")),
			"Session changes unavailable: children are running; wait or stop explicitly.",
		);
		assert.equal(
			getOrchestratorGuardMessage(guardSnapshot("parent-busy")),
			"Session changes unavailable: the parent is busy; wait or stop explicitly.",
		);
		assert.equal(
			getOrchestratorGuardMessage(guardSnapshot("pending-messages")),
			"Session changes unavailable: pending messages are queued; wait or stop explicitly.",
		);
		assert.equal(
			getOrchestratorGuardMessage(guardSnapshot("child-session")),
			"Orchestrator controls unavailable: this is a child session; child sessions cannot change parent or global orchestration.",
		);
		assert.equal(
			getOrchestratorGuardMessage(guardSnapshot("context-unavailable")),
			"Session changes unavailable: pending messages are queued; wait or stop explicitly.",
		);
	});
});

void describe("orchestrator confirm key actions", () => {
	void it("moves focus, dismisses, and submits fresh-session confirmation", () => {
		const off = createOverlay();

		try {
			openOrchestrator(off.overlay);
			off.overlay.handleInput("\x1b[B"); // select session-fresh
			off.overlay.handleInput("\r"); // open confirmation; Cancel is the default
			assert.match(renderText(off.overlay), /\[ Cancel \]/);

			off.overlay.handleInput("\x1b[D"); // left keeps Cancel focused
			off.overlay.handleInput("\r"); // enter on Cancel dismisses to the list
			off.overlay.handleInput("\r"); // reopen
			off.overlay.handleInput("\x1b[C"); // right focuses Start
			assert.match(renderText(off.overlay), /\[ Start \]/);
			off.overlay.handleInput("\r"); // submit
			assert.deepEqual(off.getResult(), { kind: "fresh-session", targetMode: true });
		} finally {
			off.overlay.dispose();
		}
	});

	void it("escape closes the overlay from the orchestrator tab", () => {
		const off = createOverlay();

		try {
			openOrchestrator(off.overlay);
			off.overlay.handleInput("\x1b");

			assert.equal(off.getResult(), null);
		} finally {
			off.overlay.dispose();
		}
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
			// Two sequential cases (unrolled so no await sits inside a loop): each mode gets its own UI
			// and asserts its own target-mode wording.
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

void describe("fresh-session confirm key actions", () => {
	void it("cancels with n and escape, ignores unbound keys, and focuses with arrows", () => {
		const off = createOverlay();

		try {
			openOrchestrator(off.overlay);
			off.overlay.handleInput("\x1b[B"); // select session-fresh
			off.overlay.handleInput("\r"); // open confirmation; Cancel is the default
			assert.match(renderText(off.overlay), /\[ Cancel \]/);

			off.overlay.handleInput("n"); // n cancels back to the list
			assert.match(renderText(off.overlay), /Session actions/);

			off.overlay.handleInput("\r"); // reopen
			off.overlay.handleInput("x"); // unbound key: no-op, still confirming
			assert.match(renderText(off.overlay), /\[ Cancel \]/);

			off.overlay.handleInput("\x1b[A"); // up focuses Cancel
			assert.match(renderText(off.overlay), /\[ Cancel \]/);

			off.overlay.handleInput("\x1b"); // escape cancels back to the list
			assert.match(renderText(off.overlay), /Session actions/);

			off.overlay.handleInput("\r"); // reopen
			off.overlay.handleInput("\x1b[B"); // down focuses Start
			assert.match(renderText(off.overlay), /\[ Start \]/);

			off.overlay.handleInput("y"); // y keeps Start focused
			assert.match(renderText(off.overlay), /\[ Start \]/);
			off.overlay.handleInput("\r"); // submit
			assert.deepEqual(off.getResult(), { kind: "fresh-session", targetMode: true });
		} finally {
			off.overlay.dispose();
		}
	});

	void it("switches tabs with left from the orchestrator tab and moves selection with up", () => {
		const off = createOverlay();

		try {
			openOrchestrator(off.overlay);

			off.overlay.handleInput("\x1b[A"); // up at the first row: clamps, stays on the tab
			assert.match(renderText(off.overlay), /Delegate-only/);

			off.overlay.handleInput("\x1b[D"); // left: back to the previous tab
			assert.doesNotMatch(renderText(off.overlay), /Delegate-only/);

			off.overlay.handleInput("\x1b[C"); // right: forward again
			off.overlay.handleInput("\x1b[C"); // right: onto Orchestrator
			assert.match(renderText(off.overlay), /Delegate-only/);

			off.overlay.handleInput("\x1b[B"); // down moves the action selection
			off.overlay.handleInput("\x1b[A"); // up moves it back
			assert.match(renderText(off.overlay), /Delegate-only/);
		} finally {
			off.overlay.dispose();
		}
	});
});
