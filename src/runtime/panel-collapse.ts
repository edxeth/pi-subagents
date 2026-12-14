import { type ExtensionAPI, type ExtensionUIContext, getAgentDir } from "@earendil-works/pi-coding-agent";
import { readJsonBoolean } from "../session/session-json.ts";
import { mergeSubagentsSettings, readSubagentsSettings } from "./subagents-settings-file.ts";

export type PanelName = "agents" | "jobs";

// WARNING: README (pi-subagents.json, Jobs widget, subagent widget) names these keys and shortcuts.
const PANELS = {
	agents: { key: "agentsWidgetCollapsed", label: "Agents", shortcut: "alt+shift+s", runs: "a subagent runs" },
	jobs: { key: "jobsWidgetCollapsed", label: "Jobs", shortcut: "alt+shift+j", runs: "a background job runs" },
} as const;

const ISSUE_PREFIX = "[pi-subagents] ";

export const COLLAPSED_TAG = " · hidden";

// WARNING: without the Kitty protocol or modifyOtherKeys (tmux without extended-keys, VTE) Alt+Shift+S and Alt+Shift+J arrive as ESC and the capital letter, which Pi's matchesKey does not take for the registered shortcuts.
const LEGACY_KEYS: Record<PanelName, string> = { agents: "\x1bS", jobs: "\x1bJ" };

type Notify = Pick<ExtensionUIContext, "notify">;

type PanelRedraw = () => boolean;

export type PanelCollapse = ReturnType<typeof createPanelCollapse>;

export function createPanelCollapse(agentDir: () => string = getAgentDir) {
	const collapsed: Record<PanelName, boolean> = { agents: false, jobs: false };
	const redraws: Record<PanelName, Set<PanelRedraw>> = { agents: new Set(), jobs: new Set() };
	const reported = new Set<string>();

	const set = (panel: PanelName, value: boolean) => {
		collapsed[panel] = value;
		let shown = false;

		for (const redraw of redraws[panel]) shown = redraw() || shown;

		return shown;
	};

	// WARNING: both panels read the same file at each session start; one broken file is reported once, as the orchestrator default does.
	const reportOnce = (ui: Notify, issue: string) => {
		if (reported.has(issue)) return;
		reported.add(issue);
		ui.notify(ISSUE_PREFIX + issue, "error");
	};

	return {
		isCollapsed(panel: PanelName) {
			return collapsed[panel];
		},
		watch(panel: PanelName, redraw: PanelRedraw) {
			redraws[panel].add(redraw);

			return () => {
				redraws[panel].delete(redraw);
			};
		},
		// WARNING: a file that cannot be read keeps the state in memory; a key that is not a boolean reads as expanded.
		load(panel: PanelName, ui: Notify) {
			const read = readSubagentsSettings(agentDir());

			if (!read.ok) {
				reportOnce(ui, `Could not load the panel collapse state: ${read.error}`);

				return;
			}

			const { key, label } = PANELS[panel];
			const raw = read.data[key];
			const saved = readJsonBoolean(raw);

			if (raw !== undefined && saved === undefined) {
				reportOnce(ui, `${read.path}: ${key} must be a boolean; the ${label} panel is expanded`);
			}

			if ((saved ?? false) !== collapsed[panel]) set(panel, saved ?? false);
		},
		// WARNING: the panel flips and redraws in place even when the save fails; the failure is reported and the file kept.
		toggle(panel: PanelName, ui: Notify) {
			const next = !collapsed[panel];
			const shown = set(panel, next);
			const saved = mergeSubagentsSettings(agentDir(), { [PANELS[panel].key]: next });

			if (!saved.ok) ui.notify(`${ISSUE_PREFIX}Could not save the panel collapse state: ${saved.error}`, "error");

			return { collapsed: next, shown };
		},
	};
}

export const panelCollapse = createPanelCollapse();

export function installPanelCollapse(pi: ExtensionAPI, panel: PanelName, collapse: PanelCollapse = panelCollapse) {
	const { label, shortcut, runs } = PANELS[panel];
	let stopListening: (() => void) | undefined;

	const toggleFromKey = (ui: Notify) => {
		const { collapsed, shown } = collapse.toggle(panel, ui);

		// WARNING: a panel off screen gives no sign of the key press; say what the next one will look like.
		if (!shown) {
			ui.notify(`${label} panel ${collapsed ? "collapsed to its header" : "expanded"}; it shows when ${runs}.`, "info");
		}
	};

	const stop = () => {
		stopListening?.();
		stopListening = undefined;
	};

	pi.on("session_start", (_event, ctx) => {
		collapse.load(panel, ctx.ui);
		stop();

		// WARNING: only the legacy bytes go through this listener; the enhanced encodings reach the registered shortcut alone, so a key press toggles once.
		if (ctx.mode === "tui") {
			stopListening = ctx.ui.onTerminalInput((data) => {
				if (data !== LEGACY_KEYS[panel]) return undefined;
				toggleFromKey(ctx.ui);

				return { consume: true };
			});
		}
	});

	pi.on("session_shutdown", stop);

	pi.registerShortcut?.(shortcut, {
		description: `Collapse or expand the ${label} panel`,
		handler: async (ctx) => {
			toggleFromKey(ctx.ui);
		},
	});
}
