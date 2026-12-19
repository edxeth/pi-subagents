import type { SubagentResult } from "../../src/types.ts";
import type { OverlayRuntime } from "../../src/tools/overlay/index.ts";
import type { Theme } from "../../src/tools/overlay/render-types.ts";
import { SubagentsOverlay } from "../../src/tools/subagents-view.ts";
import { extensionContext, recordingUi, type RecordingUi } from "../support/extension-context.ts";
import { ExtensionRecorder } from "../support/extension-recorder.ts";
import { FixtureTui } from "../support/tui-stub.ts";

function passthroughTheme() {
	return {
		fg: (_tone, text) => text,
		bg: (_color, text) => text,
		bold: (text) => text,
	} satisfies Theme;
}

export type OverlayRuntimeOverrides = Partial<Omit<OverlayRuntime, "pi" | "runningSubagents">>;

export function overlayRuntime(overrides: OverlayRuntimeOverrides = {}) {
	const recorder = new ExtensionRecorder();

	const runtime: OverlayRuntime & { recorder: ExtensionRecorder } = {
		recorder,
		pi: recorder.api,
		getShellReadyDelayMs: () => 800,
		isMuxAvailable: () => false,
		isHerdrAppSetup: () => false,
		watchBackgroundSubagent: async () => emptyResult(),
		watchSubagent: async () => emptyResult(),
		getWatcherSignal: (_running, controller) => controller.signal,
		startWidgetRefresh: () => {},
		getContextWindow: () => undefined,
		runningSubagents: new Map(),
		wireSubagentSteerBack: () => {},
		...overrides,
	};

	return runtime;
}

function emptyResult() {
	return { name: "", task: "", summary: "", exitCode: 0, elapsed: 0 } satisfies SubagentResult;
}

interface OverlayHarness {
	overlay: SubagentsOverlay;
	runtime: OverlayRuntime & { recorder: ExtensionRecorder };
	ui: RecordingUi;
	tui: FixtureTui;
	closed: () => boolean;
}

const createdOverlays: SubagentsOverlay[] = [];

export function disposeCreatedOverlays() {
	for (const overlay of createdOverlays.splice(0)) overlay.dispose();
}

export function createOverlay(options: { cwd?: string; runtime?: OverlayRuntimeOverrides; rows?: number } = {}) {
	let closeCount = 0;
	const ui = recordingUi();
	const runtime = overlayRuntime(options.runtime);
	const tui = new FixtureTui(80, options.rows ?? 24);
	const ctx = extensionContext({ cwd: options.cwd ?? "/tmp", ui });

	const overlay = new SubagentsOverlay(
		() => {
			closeCount++;
		},
		ctx,
		passthroughTheme(),
		runtime,
		tui,
	);

	createdOverlays.push(overlay);

	return { overlay, runtime, ui, tui, closed: () => closeCount > 0 } satisfies OverlayHarness;
}

const ANSI_SEQUENCE = new RegExp(`${String.fromCharCode(27)}\x5b[0-9;]*[a-zA-Z]`, "g");

export function stripAnsi(text: string) {
	return text.replaceAll(ANSI_SEQUENCE, "");
}

export function renderText(overlay: SubagentsOverlay, width = 80) {
	return overlay.render(width).map(stripAnsi).join("\n");
}
