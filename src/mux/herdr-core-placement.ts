import { childParentSession, childSessionFile } from "../launch/child-launch-env.ts";
import { randomBytes } from "node:crypto";
import type { ParentClosePolicy, SurfaceOwner } from "../types.ts";
import {
	type AppTab,
	findShownAncestor,
	getHerdrCoreTerminal,
	type HerdrCoreChildStart,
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
	owner?: SurfaceOwner;
}

export interface PlacementCore {
	requireCallerTerminal(): string;
	findShownAncestor(caller: string): HerdrCoreTerminal | undefined;
	getHerdrCoreTerminal(terminal: string): HerdrCoreTerminal;
	isHerdrCoreTerminalMissing(error: Error): boolean;
	listHerdrCoreTerminalsInTab(tab: string): string[];
	startHerdrCoreChild(start: HerdrCoreChildStart): string;
	nameHerdrAppTabWhenShown(tab: string, title: string): Promise<void>;
}

const HERDR_CORE: PlacementCore = {
	requireCallerTerminal,
	findShownAncestor,
	getHerdrCoreTerminal,
	isHerdrCoreTerminalMissing,
	listHerdrCoreTerminalsInTab,
	startHerdrCoreChild,
	nameHerdrAppTabWhenShown,
};

interface PaneSize {
	cols: number;
	rows: number;
}

interface PlacedChild {
	terminal: string;
	estimate: PaneSize;
}

interface ProbedChild {
	child: PlacedChild;
	terminal: HerdrCoreTerminal | undefined;
}

interface Placement {
	name: string;
	options: HerdrCoreSurfaceOptions;
	core: PlacementCore;
}

const OWN_TAB_ID_BYTES = 6;

const HEADLESS_DEFAULT_SIZE: PaneSize = { cols: 200, rows: 120 };

const UNTITLED_GROUP = "Pi";

const placementGroups = new Map<string, PlacedChild[]>();

function placementGroupKey(tab: string) {
	const parentSession = childSessionFile() ?? childParentSession() ?? `process:${process.pid}`;

	return `${parentSession}\0${tab}`;
}

function rememberGroup(key: string, placed: PlacedChild[]) {
	if (placed.length === 0) placementGroups.delete(key);
	else placementGroups.set(key, placed);
}

function knownSize(terminal: HerdrCoreTerminal) {
	return terminal.cols && terminal.rows ? { cols: terminal.cols, rows: terminal.rows } : undefined;
}

function probeTerminal(core: PlacementCore, address: string) {
	try {
		return core.getHerdrCoreTerminal(address);
	} catch (error) {
		if (error instanceof Error && core.isHerdrCoreTerminalMissing(error)) return undefined;

		throw error;
	}
}

function probeChildrenInTab(core: PlacementCore, group: readonly PlacedChild[], tab: string) {
	return group.map((child) => {
		const terminal = probeTerminal(core, child.terminal);

		return { child, terminal: terminal?.state === "live" && terminal.appTab?.tab === tab ? terminal : undefined };
	});
}

function clamped(estimate: PaneSize, reported: PaneSize | undefined) {
	return reported
		? { cols: Math.min(reported.cols, estimate.cols), rows: Math.min(reported.rows, estimate.rows) }
		: estimate;
}

function liveChildren(probes: readonly ProbedChild[]) {
	return probes.flatMap(({ child, terminal }) =>
		terminal ? [{ terminal: child.terminal, estimate: clamped(child.estimate, knownSize(terminal)) }] : [],
	);
}

function newTabId() {
	return `pi-subagents-${randomBytes(OWN_TAB_ID_BYTES).toString("hex")}`;
}

function startInOwnTab({ name, options, core }: Placement, space: string) {
	const appTab: AppTab = { space, tab: newTabId() };
	const terminal = core.startHerdrCoreChild({ name, parentClosePolicy: options.parentClosePolicy, appTab });

	void core.nameHerdrAppTabWhenShown(appTab.tab, name);

	return terminal;
}

interface Halving {
	fits(pane: PaneSize): boolean;
	halves(pane: PaneSize): { kept: PaneSize; added: PaneSize };
}

const EXACT_HALVING: Halving = {
	fits: canHalvePane,
	halves: ({ cols, rows }) => ({
		kept: { cols: Math.floor(cols / 2), rows },
		added: { cols: cols - Math.floor(cols / 2), rows },
	}),
};

// WARNING: the Herdr app's split costs 2 columns: a live run drew a 144-column pane as 71 + 71, never 72 + 72.
const SPLIT_COST_COLUMNS = 2;

const DRAWN_HALVING: Halving = {
	fits: ({ cols, rows }) => canHalvePane({ cols: cols - SPLIT_COST_COLUMNS, rows }),
	halves: ({ cols, rows }) => {
		const half = { cols: Math.floor((cols - SPLIT_COST_COLUMNS) / 2), rows };

		return { kept: half, added: half };
	},
};

function afterSplit(placed: readonly PlacedChild[], halved: PaneSize, terminal: string, halving: Halving) {
	const { kept, added } = halving.halves(halved);
	const newest = placed.at(-1);
	const earlier = newest ? [...placed.slice(0, -1), { terminal: newest.terminal, estimate: kept }] : [...placed];

	return [...earlier, { terminal, estimate: added }];
}

function startInParentTab(
	{ name, options, core }: Placement,
	appTab: AppTab,
	placed: PlacedChild[],
	halved: PaneSize | undefined,
) {
	const key = placementGroupKey(appTab.tab);
	const terminal = core.startHerdrCoreChild({ name, parentClosePolicy: options.parentClosePolicy, appTab });

	rememberGroup(key, halved ? afterSplit(placed, halved, terminal, EXACT_HALVING) : placed);

	return terminal;
}

function readParentTab(core: PlacementCore, shown: HerdrCoreTerminal, appTab: AppTab) {
	const probes = probeChildrenInTab(core, placementGroups.get(placementGroupKey(appTab.tab)) ?? [], appTab.tab);
	const placed = liveChildren(probes);
	const tabTerminals = core.listHerdrCoreTerminalsInTab(appTab.tab);
	const known = new Set([shown.address, ...placed.map((child) => child.terminal)]);
	const halved = placed.at(-1)?.estimate ?? knownSize(shown);
	const fits = tabTerminals.every((terminal) => known.has(terminal)) && halved !== undefined && canHalvePane(halved);

	return { placed, tabTerminals, halved: fits ? halved : undefined };
}

function startAuto(placement: Placement, shown: HerdrCoreTerminal, appTab: AppTab) {
	const parentTab = readParentTab(placement.core, shown, appTab);

	if (parentTab.halved) return startInParentTab(placement, appTab, parentTab.placed, parentTab.halved);
	rememberGroup(placementGroupKey(appTab.tab), parentTab.placed);

	return startInOwnTab(placement, appTab.space);
}

interface DisplayMember {
	terminal: string;
	least: PaneSize;
}

interface VerifiedDisplay {
	unsplit: PaneSize;
	// WARNING: members run in split order, parent first; the next split halves the last one.
	members: DisplayMember[];
}

interface ParentDisplay {
	generation: number;
	verified: VerifiedDisplay | undefined;
}

interface SharedMember {
	terminal: string;
	estimate: PaneSize | undefined;
}

interface SharedTab {
	tab: string;
	members: SharedMember[];
	display: string;
	generation: number;
}

interface OwnerSpace {
	current: SharedTab | undefined;
	groupsNamed: number;
}

interface GroupedOwner {
	displays: Map<string, ParentDisplay>;
	spaces: Map<string, OwnerSpace>;
}

interface GroupedPlacementState {
	owners: Map<string, GroupedOwner>;
	// WARNING: the rename chains must outlive /reload, or a singleton rename can land after the group rename.
	tabRenames: Map<string, Promise<void>>;
}

declare global {
	// WARNING: bump the V<n> suffix of a globalThis slot whenever its stored structure changes; /reload adopts the old value.
	var piSubagentsGroupedPlacementV3: GroupedPlacementState | undefined;
}

// WARNING: after /reload the state may be an older evaluation's objects; add behavior as functions over them.
const groupedState = (globalThis.piSubagentsGroupedPlacementV3 ??= { owners: new Map(), tabRenames: new Map() });

const groupedOwners = groupedState.owners;

const tabRenames = groupedState.tabRenames;

export function releaseGroupedPlacement(sessionId: string) {
	groupedOwners.delete(sessionId);
}

function groupedOwner(sessionId: string) {
	const existing = groupedOwners.get(sessionId);

	if (existing) return existing;
	const created: GroupedOwner = { displays: new Map(), spaces: new Map() };
	groupedOwners.set(sessionId, created);

	return created;
}

function isHeadlessDefault(size: PaneSize) {
	return size.cols === HEADLESS_DEFAULT_SIZE.cols && size.rows === HEADLESS_DEFAULT_SIZE.rows;
}

function below(size: PaneSize, expected: PaneSize) {
	return size.cols < expected.cols || size.rows < expected.rows;
}

function drawnSize(terminal: HerdrCoreTerminal) {
	const reported = knownSize(terminal);

	return reported && !isHeadlessDefault(reported) ? reported : undefined;
}

function sameMembers(listed: readonly string[], expected: readonly string[]) {
	const wanted = new Set(expected);

	return listed.length === wanted.size && listed.every((terminal) => wanted.has(terminal));
}

// WARNING: herdr-core reports 200x120 for a pane the app has not drawn yet; only a drawn size verifies a display.
function measureAlone(display: ParentDisplay, shown: HerdrCoreTerminal) {
	const current = drawnSize(shown);
	const before = display.verified?.unsplit;

	if (before && (!current || below(current, before))) display.generation += 1;
	display.verified = current && { unsplit: current, members: [{ terminal: shown.address, least: current }] };
}

function memberShrank(core: PlacementCore, shown: HerdrCoreTerminal, member: DisplayMember) {
	if (member.terminal === shown.address) {
		const current = knownSize(shown);

		return !current || below(current, member.least);
	}

	const terminal = probeTerminal(core, member.terminal);

	if (terminal?.state !== "live") return true;
	const drawn = drawnSize(terminal);

	return drawn !== undefined && below(drawn, member.least);
}

function verifyDisplay(
	core: PlacementCore,
	owner: GroupedOwner,
	key: string,
	shown: HerdrCoreTerminal,
	tabTerminals: readonly string[],
) {
	const display = owner.displays.get(key) ?? { generation: 0, verified: undefined };

	owner.displays.set(key, display);

	if (tabTerminals.length === 1 && tabTerminals[0] === shown.address) {
		measureAlone(display, shown);

		return display;
	}

	const { verified } = display;

	if (!verified) return display;

	const changed =
		!sameMembers(
			tabTerminals,
			verified.members.map((member) => member.terminal),
		) || verified.members.some((member) => memberShrank(core, shown, member));

	if (changed) {
		display.verified = undefined;
		display.generation += 1;
	}

	return display;
}

function sizedMembers(members: readonly SharedMember[]) {
	const sized: PlacedChild[] = [];

	for (const { terminal, estimate } of members) {
		if (!estimate) return undefined;
		sized.push({ terminal, estimate });
	}

	return sized;
}

function smallestPane(members: readonly PlacedChild[]) {
	return members.reduce<PaneSize | undefined>(
		(smallest, { estimate }) =>
			smallest
				? { cols: Math.min(smallest.cols, estimate.cols), rows: Math.min(smallest.rows, estimate.rows) }
				: estimate,
		undefined,
	);
}

function liveSharedMembers(core: PlacementCore, shared: SharedTab, space: string) {
	const members: SharedMember[] = [];

	for (const member of shared.members) {
		const terminal = probeTerminal(core, member.terminal);

		if (terminal?.state !== "live" || terminal.appTab?.tab !== shared.tab || terminal.appTab.space !== space) {
			return undefined;
		}

		members.push({
			terminal: member.terminal,
			estimate: member.estimate && clamped(member.estimate, knownSize(terminal)),
		});
	}

	const listed = core.listHerdrCoreTerminalsInTab(shared.tab);

	return members.length > 0 &&
		sameMembers(
			listed,
			members.map((member) => member.terminal),
		)
		? members
		: undefined;
}

function reusableSharedTab(
	core: PlacementCore,
	shared: SharedTab | undefined,
	space: string,
	key: string,
	display: ParentDisplay,
) {
	if (!shared || shared.display !== key || shared.generation !== display.generation || !display.verified) {
		return undefined;
	}

	const live = liveSharedMembers(core, shared, space);
	const members = live && sizedMembers(live);
	const smallest = members && smallestPane(members);

	return members && smallest && DRAWN_HALVING.fits(smallest) ? { shared, members, smallest } : undefined;
}

function renameTab(core: PlacementCore, tab: string, title: string) {
	const renamed = (tabRenames.get(tab) ?? Promise.resolve()).then(() => core.nameHerdrAppTabWhenShown(tab, title));

	tabRenames.set(tab, renamed);
	void renamed.finally(() => {
		if (tabRenames.get(tab) === renamed) tabRenames.delete(tab);
	});
}

function groupTitle(owner: SurfaceOwner, number: number) {
	const base = `${owner.title || UNTITLED_GROUP} agents`;

	return number > 1 ? `${base} ${number}` : base;
}

function startInSharedTab(
	placement: Placement,
	owner: SurfaceOwner,
	space: string,
	key: string,
	display: ParentDisplay,
) {
	const { name, options, core } = placement;
	const state = groupedOwner(owner.sessionId);
	const spaceState = state.spaces.get(space) ?? { current: undefined, groupsNamed: 0 };

	state.spaces.set(space, spaceState);
	const reusable = reusableSharedTab(core, spaceState.current, space, key, display);

	if (reusable) {
		const { tab } = reusable.shared;
		const appTab = { space, tab };
		const terminal = core.startHerdrCoreChild({ name, parentClosePolicy: options.parentClosePolicy, appTab });

		spaceState.current = {
			...reusable.shared,
			members: afterSplit(reusable.members, reusable.smallest, terminal, DRAWN_HALVING),
		};

		if (reusable.members.length === 1) {
			spaceState.groupsNamed += 1;
			renameTab(core, tab, groupTitle(owner, spaceState.groupsNamed));
		}

		return terminal;
	}

	const tab = newTabId();

	const terminal = core.startHerdrCoreChild({
		name,
		parentClosePolicy: options.parentClosePolicy,
		appTab: { space, tab },
	});

	spaceState.current = {
		tab,
		members: [{ terminal, estimate: display.verified?.unsplit }],
		display: key,
		generation: display.generation,
	};
	renameTab(core, tab, name);

	return terminal;
}

function startGrouped(placement: Placement, shown: HerdrCoreTerminal, appTab: AppTab) {
	const { owner } = placement.options;

	if (!owner)
		throw new Error(`grouped placement of child "${placement.name}" needs the parent session that owns its tab`);
	const { core, name, options } = placement;
	const key = placementGroupKey(appTab.tab);
	// WARNING: grouped decides by its durable display only; auto's module-local estimates are lost on /reload.
	const parentTab = readParentTab(core, shown, appTab);
	const display = verifyDisplay(core, groupedOwner(owner.sessionId), key, shown, parentTab.tabTerminals);
	const { verified } = display;
	const halved = verified?.members.at(-1);

	if (verified && halved && DRAWN_HALVING.fits(halved.least)) {
		const terminal = core.startHerdrCoreChild({ name, parentClosePolicy: options.parentClosePolicy, appTab });
		const { kept, added } = DRAWN_HALVING.halves(halved.least);

		verified.members = [
			...verified.members.slice(0, -1),
			{ terminal: halved.terminal, least: kept },
			{ terminal, least: added },
		];
		rememberGroup(key, afterSplit(parentTab.placed, halved.least, terminal, DRAWN_HALVING));

		return terminal;
	}

	rememberGroup(key, parentTab.placed);

	return startInSharedTab(placement, owner, appTab.space, key, display);
}

export function createHerdrCoreChildSurface(name: string, options: HerdrCoreSurfaceOptions, core = HERDR_CORE) {
	const shown = core.findShownAncestor(core.requireCallerTerminal());
	const placement: Placement = { name, options, core };

	if (!shown?.appTab)
		return core.startHerdrCoreChild({ name, parentClosePolicy: options.parentClosePolicy, appTab: undefined });

	const policy = resolveHerdrPlacementPolicy(options.policy);

	if (policy === "tab") return startInOwnTab(placement, shown.appTab.space);

	if (policy === "auto") return startAuto(placement, shown, shown.appTab);

	if (policy === "grouped") return startGrouped(placement, shown, shown.appTab);

	const placed = liveChildren(
		probeChildrenInTab(core, placementGroups.get(placementGroupKey(shown.appTab.tab)) ?? [], shown.appTab.tab),
	);

	return startInParentTab(placement, shown.appTab, placed, placed.at(-1)?.estimate ?? knownSize(shown));
}
