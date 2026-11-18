import type { SubagentResult } from "../../src/types.ts";
import type { OverlayRuntime } from "../../src/tools/overlay/index.ts";
import type { Theme } from "../../src/tools/overlay/render-types.ts";
import { SubagentsOverlay } from "../../src/tools/subagents-view.ts";
import { extensionContext, recordingUi, type RecordingUi } from "../support/extension-context.ts";
import { ExtensionRecorder } from "../support/extension-recorder.ts";
import { FixtureTui } from "../support/tui-stub.ts";

/** A passthrough theme so render-text assertions see plain characters. */
function overlayTheme(): Theme {
	return {
		fg: (_tone, text) => text,
		bg: (_color, text) => text,
		bold: (text) => text,
	};
}

/** Runtime overrides tests commonly need; every member keeps a neutral default. */
export type OverlayRuntimeOverrides = Partial<Omit<OverlayRuntime, "pi" | "runningSubagents">>;

/**
 * A complete `OverlayRuntime` wired to a fresh `ExtensionRecorder`, so tests
 * can drive watch results and observe `pi` traffic through one object.
 */
export function overlayRuntime(
	overrides: OverlayRuntimeOverrides = {},
): OverlayRuntime & { recorder: ExtensionRecorder } {
	const recorder = new ExtensionRecorder();

	return {
		recorder,
		pi: recorder.api,
		getShellReadyDelayMs: () => 800,
		isMuxAvailable: () => false,
		watchBackgroundSubagent: async () => emptyResult(),
		watchSubagent: async () => emptyResult(),
		getWatcherSignal: (_running, controller) => controller.signal,
		startWidgetRefresh: () => {},
		getContextWindow: () => undefined,
		runningSubagents: new Map(),
		wireSubagentSteerBack: () => {},
		...overrides,
	};
}

function emptyResult(): SubagentResult {
	return { name: "", task: "", summary: "", exitCode: 0, elapsed: 0 };
}

/** A closed overlay plus the fixtures that drive it. */
export interface OverlayHarness {
	overlay: SubagentsOverlay;
	runtime: OverlayRuntime & { recorder: ExtensionRecorder };
	ui: RecordingUi;
	tui: FixtureTui;
	/** True once the overlay has invoked its close callback. */
	closed: () => boolean;
}

/** Build an overlay wired to a recording UI and a recording runtime. */
const createdOverlays: SubagentsOverlay[] = [];

/** Dispose every overlay that `createOverlay` made, so a failed assertion cannot leave a refresh timer running. */
export function disposeCreatedOverlays(): void {
	for (const overlay of createdOverlays.splice(0)) overlay.dispose();
}

export function createOverlay(
	options: { cwd?: string; runtime?: OverlayRuntimeOverrides; rows?: number } = {},
): OverlayHarness {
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
		overlayTheme(),
		runtime,
		tui,
	);

	createdOverlays.push(overlay);

	return { overlay, runtime, ui, tui, closed: () => closeCount > 0 };
}

/** Matches an ANSI CSI sequence built from an escape byte plus a bracket. */
const ANSI_SEQUENCE = new RegExp(`${String.fromCharCode(27)}\x5b[0-9;]*[a-zA-Z]`, "g");

/** Strip ANSI escape sequences so assertions match on plain text. */
export function stripAnsi(text: string): string {
	return text.replaceAll(ANSI_SEQUENCE, "");
}

/** Render the overlay at a width and join it into plain text. */
export function renderText(overlay: SubagentsOverlay, width = 80): string {
	return overlay.render(width).map(stripAnsi).join("\n");
}
