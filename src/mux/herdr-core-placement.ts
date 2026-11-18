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
import { canHalvePane, type HerdrPlacementPolicy, resolveHerdrPlacementPolicy } from "./herdr-placement-policy.ts";

export interface HerdrCoreSurfaceOptions {
	parentClosePolicy: ParentClosePolicy;
	policy?: HerdrPlacementPolicy;
}

interface PaneSize {
	cols: number;
	rows: number;
}

interface PlacedChild {
	terminal: string;
	estimate: PaneSize;
}

const OWN_TAB_ID_BYTES = 6;

const placementGroups = new Map<string, PlacedChild[]>();

function placementGroupKey(tab: string) {
	const parentSession =
		process.env.PI_SUBAGENT_SESSION ?? process.env.PI_SUBAGENT_PARENT_SESSION ?? `process:${process.pid}`;

	return `${parentSession}\0${tab}`;
}

function knownSize(terminal: HerdrCoreTerminal) {
	return terminal.cols && terminal.rows ? { cols: terminal.cols, rows: terminal.rows } : undefined;
}

function liveChildrenInTab(group: readonly PlacedChild[], tab: string) {
	return group.flatMap((child) => {
		let terminal: HerdrCoreTerminal;

		try {
			terminal = getHerdrCoreTerminal(child.terminal);
		} catch (error) {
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

function startInOwnTab(name: string, options: HerdrCoreSurfaceOptions, space: string) {
	const appTab: AppTab = { space, tab: `pi-subagents-${randomBytes(OWN_TAB_ID_BYTES).toString("hex")}` };
	const terminal = startHerdrCoreChild({ name, parentClosePolicy: options.parentClosePolicy, appTab });

	void nameHerdrAppTabWhenShown(appTab.tab, name);

	return terminal;
}

function startInParentTab(
	name: string,
	options: HerdrCoreSurfaceOptions,
	appTab: AppTab,
	placed: PlacedChild[],
	halved: PaneSize | undefined,
) {
	const key = placementGroupKey(appTab.tab);
	const terminal = startHerdrCoreChild({ name, parentClosePolicy: options.parentClosePolicy, appTab });

	if (!halved) {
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

function startAuto(name: string, options: HerdrCoreSurfaceOptions, shown: HerdrCoreTerminal, appTab: AppTab) {
	const placed = liveChildrenInTab(placementGroups.get(placementGroupKey(appTab.tab)) ?? [], appTab.tab);
	const known = new Set([shown.address, ...placed.map((child) => child.terminal)]);
	const lastPaneKnown = listHerdrCoreTerminalsInTab(appTab.tab).every((terminal) => known.has(terminal));
	const halved = placed.at(-1)?.estimate ?? knownSize(shown);

	if (!lastPaneKnown || !halved || !canHalvePane(halved)) {
		placementGroups.set(placementGroupKey(appTab.tab), placed);

		return startInOwnTab(name, options, appTab.space);
	}

	return startInParentTab(name, options, appTab, placed, halved);
}

export function createHerdrCoreChildSurface(name: string, options: HerdrCoreSurfaceOptions) {
	const shown = findShownAncestor(requireCallerTerminal());

	if (!shown?.appTab)
		return startHerdrCoreChild({ name, parentClosePolicy: options.parentClosePolicy, appTab: undefined });

	const policy = resolveHerdrPlacementPolicy(options.policy ?? process.env.PI_SUBAGENT_HERDR_PLACEMENT);

	if (policy === "tab") return startInOwnTab(name, options, shown.appTab.space);

	if (policy === "auto") return startAuto(name, options, shown, shown.appTab);

	const placed = liveChildrenInTab(placementGroups.get(placementGroupKey(shown.appTab.tab)) ?? [], shown.appTab.tab);

	return startInParentTab(name, options, shown.appTab, placed, placed.at(-1)?.estimate ?? knownSize(shown));
}
