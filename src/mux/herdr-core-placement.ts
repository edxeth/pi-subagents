import { randomBytes } from "node:crypto";
import type { ParentClosePolicy } from "../types.ts";
import {
	type AppTab,
	findShownAncestor,
	getHerdrCoreTerminal,
	type HerdrCoreTerminal,
	isHerdrCoreTerminalMissing,
	listHerdrCoreTerminalsInTab,
	nameHerdrAppTabWhenShown,
	requireCallerTerminal,
	startHerdrCoreChild,
} from "./herdr-core.ts";
import { canSplitHerdrPane, type HerdrPlacementPolicy, resolveHerdrPlacementPolicy } from "./herdr-surfaces.ts";

/**
 * Where an interactive child of a herdr-core parent opens in the Herdr app. Placement uses only the labels the app
 * reads (`herdr.space`, `herdr.tab`), so it never moves the person's focus and works with the phone app alone. The app
 * adds a labeled terminal to the tab's outer split and halves the last pane there (in a tab with one pane, a split to
 * the right); a tab id it does not know becomes a new tab with that id. README "herdr-core children" is the contract.
 */

export interface HerdrCoreSurfaceOptions {
	/** herdr-core ends a child with its parent's program unless the policy is `continue`. */
	parentClosePolicy: ParentClosePolicy;
	/** The Herdr placement policy (README "Herdr placement"); the parent's default when absent. */
	policy?: HerdrPlacementPolicy;
}

interface PaneSize {
	cols: number;
	rows: number;
}

/** A child this parent Pi placed in the parent's tab, with the pane size the app's halving gives it. */
interface PlacedChild {
	terminal: string;
	estimate: PaneSize;
}

const OWN_TAB_ID_BYTES = 6;

/**
 * Children this parent session placed in a tab, newest last, whatever their policy: the app halves the last pane of the
 * whole tab, so every child in it shapes the next split.
 */
const placementGroups = new Map<string, PlacedChild[]>();

function placementGroupKey(tab: string): string {
	const parentSession =
		process.env.PI_SUBAGENT_SESSION ?? process.env.PI_SUBAGENT_PARENT_SESSION ?? `process:${process.pid}`;

	return `${parentSession}\0${tab}`;
}

function knownSize(terminal: HerdrCoreTerminal): PaneSize | undefined {
	return terminal.cols && terminal.rows ? { cols: terminal.cols, rows: terminal.rows } : undefined;
}

/**
 * A pane that has not been drawn yet reports hc's default size, so a reported size never counts above the size the
 * app's halving gives the pane. A child that ended, was removed, or was moved to another tab leaves the group.
 */
function liveChildrenInTab(group: readonly PlacedChild[], tab: string): PlacedChild[] {
	return group.flatMap((child) => {
		let terminal: HerdrCoreTerminal;

		try {
			terminal = getHerdrCoreTerminal(child.terminal);
		} catch (error) {
			// Closing a child removes its terminal.
			if (error instanceof Error && isHerdrCoreTerminalMissing(error)) return [];

			throw error;
		}

		if (terminal.state !== "live" || terminal.appTab?.tab !== tab) return [];
		const reported = knownSize(terminal);

		if (!reported) return [child];

		return [
			{
				terminal: child.terminal,
				estimate: {
					cols: Math.min(reported.cols, child.estimate.cols),
					rows: Math.min(reported.rows, child.estimate.rows),
				},
			},
		];
	});
}

/** Whether halving a pane of this size, along the row a tab with one pane splits into, keeps both halves usable. */
function canHalve(size: PaneSize): boolean {
	return canSplitHerdrPane({ paneId: "", x: 0, y: 0, width: size.cols, height: size.rows }, "right", 0.5);
}

/** A child in a new tab of the shown ancestor's space, named after the child once the app shows the tab. */
function startInOwnTab(name: string, options: HerdrCoreSurfaceOptions, space: string): string {
	const appTab: AppTab = { space, tab: `pi-subagents-${randomBytes(OWN_TAB_ID_BYTES).toString("hex")}` };
	const terminal = startHerdrCoreChild({ name, parentClosePolicy: options.parentClosePolicy, appTab });

	void nameHerdrAppTabWhenShown(appTab.tab, name);

	return terminal;
}

/** Start a child in the parent's tab and record the pane the app's halving gives it, when its source's size is known. */
function startInParentTab(
	name: string,
	options: HerdrCoreSurfaceOptions,
	appTab: AppTab,
	placed: PlacedChild[],
	halved: PaneSize | undefined,
): string {
	const key = placementGroupKey(appTab.tab);
	const terminal = startHerdrCoreChild({ name, parentClosePolicy: options.parentClosePolicy, appTab });

	if (!halved) {
		// Without a size the child cannot be predicted; it counts as a pane of unknown size from now on.
		placementGroups.set(key, placed);

		return terminal;
	}

	const kept = Math.floor(halved.cols / 2);
	const newest = placed.at(-1);

	const earlier = newest
		? [...placed.slice(0, -1), { terminal: newest.terminal, estimate: { cols: kept, rows: halved.rows } }]
		: placed;

	placementGroups.set(key, [...earlier, { terminal, estimate: { cols: halved.cols - kept, rows: halved.rows } }]);

	return terminal;
}

/**
 * `auto`: the parent's tab while the pane the app will halve stays at least PI_SUBAGENT_HERDR_MIN_COLUMNS by
 * PI_SUBAGENT_HERDR_MIN_ROWS in both halves, then a tab of its own for each further child, as Herdr TUI overflows.
 * The halved pane is the last one in the tab: the newest child this parent placed there, else the shown ancestor's
 * own pane. That holds only while the tab holds nothing else; a pane anyone else added (the person, another parent, a
 * child of a child) leaves the last pane unknown, and the child gets a tab of its own.
 */
function startAuto(name: string, options: HerdrCoreSurfaceOptions, shown: HerdrCoreTerminal, appTab: AppTab): string {
	const placed = liveChildrenInTab(placementGroups.get(placementGroupKey(appTab.tab)) ?? [], appTab.tab);
	const known = new Set([shown.address, ...placed.map((child) => child.terminal)]);
	const lastPaneKnown = listHerdrCoreTerminalsInTab(appTab.tab).every((terminal) => known.has(terminal));
	const halved = placed.at(-1)?.estimate ?? knownSize(shown);

	if (!lastPaneKnown || !halved || !canHalve(halved)) {
		placementGroups.set(placementGroupKey(appTab.tab), placed);

		return startInOwnTab(name, options, appTab.space);
	}

	return startInParentTab(name, options, appTab, placed, halved);
}

/**
 * Start an interactive child's terminal. A parent the app does not show (no shown ancestor) gets a child without a
 * pane, listed under it in the agent lists. `tab` opens each child in a tab of its own; `right`, `down`,
 * `right-stack` and `down-stack` keep every child in the parent's tab without a size check (the app picks the
 * direction); `auto` is described at startAuto.
 */
export function createHerdrCoreChildSurface(name: string, options: HerdrCoreSurfaceOptions): string {
	const shown = findShownAncestor(requireCallerTerminal());

	if (!shown?.appTab)
		return startHerdrCoreChild({ name, parentClosePolicy: options.parentClosePolicy, appTab: undefined });

	const policy = resolveHerdrPlacementPolicy(options.policy ?? process.env.PI_SUBAGENT_HERDR_PLACEMENT);

	if (policy === "tab") return startInOwnTab(name, options, shown.appTab.space);

	if (policy === "auto") return startAuto(name, options, shown, shown.appTab);

	const placed = liveChildrenInTab(placementGroups.get(placementGroupKey(shown.appTab.tab)) ?? [], shown.appTab.tab);

	return startInParentTab(name, options, shown.appTab, placed, placed.at(-1)?.estimate ?? knownSize(shown));
}
