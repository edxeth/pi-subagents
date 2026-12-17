import { type ExtensionAPI, type ExtensionUIContext, getAgentDir } from "@earendil-works/pi-coding-agent";
import { isJsonObject, type JsonObject, type JsonValue } from "../session/session-json.ts";
import { fitKeepingTail } from "./cell-fit.ts";
import { keysOf } from "./extension-keybindings.ts";
import { readSubagentsSettings, writeSubagentsSettings } from "./subagents-settings-file.ts";

export type PanelName = "agents" | "jobs";

// WARNING: README (UI, Jobs widget, keybindings) names the panels object, its words and these shortcuts.
const PANELS = {
	agents: { label: "Agents", action: "agents.panel.toggle", runs: "a subagent runs" },
	jobs: { label: "Jobs", action: "jobs.panel.toggle", runs: "a background job runs" },
} as const;

const SETTINGS_KEY = "panels";

const WORDS = { collapsed: "collapsed", expanded: "expanded" } as const;

const ISSUE_PREFIX = "[pi-subagents] ";

// WARNING: README (UI): both panels start collapsed when pi-subagents.json does not say otherwise.
const DEFAULT_COLLAPSED = true;

// WARNING: README (Jobs widget, subagent widget) shows these marks; a click toggles a panel only on its mark, which widget-slot.ts finds by this text.
export const PANEL_TOGGLE_MARKS = { expanded: "[-]", collapsed: "[+]" } as const;

export function panelHeader(header: string, collapsed: boolean, width: number, muted: (text: string) => string) {
	const mark = collapsed ? PANEL_TOGGLE_MARKS.collapsed : PANEL_TOGGLE_MARKS.expanded;

	return fitKeepingTail(header, ` ${muted(mark)}`, width);
}

type Notify = Pick<ExtensionUIContext, "notify">;

type PanelRedraw = () => boolean;

export type PanelCollapse = ReturnType<typeof createPanelCollapse>;

export function createPanelCollapse(agentDir: () => string = getAgentDir) {
	const collapsed: Record<PanelName, boolean> = { agents: DEFAULT_COLLAPSED, jobs: DEFAULT_COLLAPSED };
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
		// WARNING: a file that cannot be read keeps the state in memory and is never written; a value that is not one of the two words reads as the default and stays as written.
		load(panel: PanelName, ui: Notify) {
			const read = readSubagentsSettings(agentDir());

			if (!read.ok) {
				reportOnce(ui, `Could not load the panel collapse state: ${read.error}`);

				return;
			}

			const saved = savedState(read.data[SETTINGS_KEY], panel);

			if (saved.issue) reportOnce(ui, `${read.path}: ${saved.issue}`);

			const next = saved.collapsed ?? DEFAULT_COLLAPSED;

			if (next !== collapsed[panel]) set(panel, next);
		},
		// WARNING: the panel flips and redraws in place even when the save fails; the failure is reported and the file kept.
		toggle(panel: PanelName, ui: Notify) {
			const next = !collapsed[panel];
			const shown = set(panel, next);
			const saved = savePanel(agentDir(), panel, next);

			if (!saved.ok) ui.notify(`${ISSUE_PREFIX}Could not save the panel collapse state: ${saved.error}`, "error");

			return { collapsed: next, shown };
		},
	};
}

function savedState(panels: JsonValue | undefined, panel: PanelName) {
	const { label } = PANELS[panel];
	const fallback = `the ${label} panel is ${DEFAULT_COLLAPSED ? WORDS.collapsed : WORDS.expanded}`;

	if (panels === undefined) return { missing: true };

	if (!isJsonObject(panels)) {
		return {
			issue: `${SETTINGS_KEY} must be an object that maps agents and jobs to "collapsed" or "expanded"; ${fallback}`,
		};
	}

	const value = panels[panel];

	if (value === undefined) return { missing: true };

	if (value === WORDS.collapsed) return { collapsed: true };

	if (value === WORDS.expanded) return { collapsed: false };

	return { issue: `${SETTINGS_KEY}.${panel} must be "collapsed" or "expanded"; ${fallback}` };
}

// WARNING: keeps every other key of the file and the other panel's entry; a panels value that is not an object is the operator's to fix and is never replaced.
function savePanel(agentDir: string, panel: PanelName, collapsedNow: boolean) {
	const read = readSubagentsSettings(agentDir);

	if (!read.ok) return { ok: false, path: read.path, error: read.error };
	const raw = read.data[SETTINGS_KEY];
	const panels = raw === undefined ? {} : raw;

	if (!isJsonObject(panels)) {
		return {
			ok: false,
			path: read.path,
			error: `${read.path}: ${SETTINGS_KEY} is not an object, so it was not changed`,
		};
	}

	const word = collapsedNow ? WORDS.collapsed : WORDS.expanded;

	return writeSubagentsSettings(read, { ...read.data, [SETTINGS_KEY]: { ...panels, [panel]: word } });
}

// WARNING: README (UI): the panels value with each missing panel added as the default word, for a panels value that is missing or an object; undefined when nothing is missing or the value is the operator's to fix.
export function withPanelDefaults(settings: JsonObject) {
	const panels = settings[SETTINGS_KEY];

	if (panels !== undefined && !isJsonObject(panels)) return undefined;
	const word = DEFAULT_COLLAPSED ? WORDS.collapsed : WORDS.expanded;
	const added = Object.keys(PANELS).filter((name) => panels?.[name] === undefined);

	if (added.length === 0) return undefined;
	const value: JsonObject = { ...panels, ...Object.fromEntries(added.map((name) => [name, word])) };

	return { key: SETTINGS_KEY, value, added: added.map((name) => `${SETTINGS_KEY}.${name}`) };
}

export const panelCollapse = createPanelCollapse();

export function installPanelCollapse(pi: ExtensionAPI, panel: PanelName, collapse: PanelCollapse = panelCollapse) {
	const { label, action, runs } = PANELS[panel];

	const toggleFromKey = (ui: Notify) => {
		const { collapsed, shown } = collapse.toggle(panel, ui);

		// WARNING: a panel off screen gives no sign of the key press; say what the next one will look like.
		if (!shown) {
			ui.notify(`${label} panel ${collapsed ? "collapsed to its header" : "expanded"}; it shows when ${runs}.`, "info");
		}
	};

	pi.on("session_start", (_event, ctx) => {
		collapse.load(panel, ctx.ui);
	});

	for (const key of keysOf(action)) {
		pi.registerShortcut?.(key, {
			description: `Collapse or expand the ${label} panel`,
			handler: async (ctx) => {
				toggleFromKey(ctx.ui);
			},
		});
	}
}
