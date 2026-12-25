import type { PlacementCore } from "../../src/mux/herdr-core-placement.ts";
import type { HerdrCoreChildStart, HerdrCoreTerminal } from "../../src/mux/herdr-core.ts";

export const PARENT_TERMINAL = "p";

let models = 0;

export const PARENT_SPACE = "space";

const HEADLESS_DEFAULT = { cols: 200, rows: 120 };

// WARNING: the real app's split costs 2 columns (a 144-column pane became 71 + 71 in a live run); the model draws the same.
const SPLIT_COST_COLUMNS = 2;

export interface Size {
	cols: number;
	rows: number;
}

type TabOp =
	| { kind: "split"; at: number; terminal: string }
	| { kind: "close"; terminal: string }
	| { kind: "drag"; at: number; cols: number };

interface ModelTab {
	space: string;
	first: string;
	ops: TabOp[];
}

interface ModelTerminal {
	tab: string;
	reported: Size | undefined;
	drawn: boolean;
}

export interface ModelStart {
	terminal: string;
	tab: string;
	halvedBefore: Size | undefined;
	reopened: boolean;
}

class MissingTerminal extends Error {}

export class HerdrAppModel {
	display: Size;

	// WARNING: one id per model: the placement remembers the children of a tab for the life of its module.
	readonly parentTab = `parent-tab-${(models += 1)}`;

	readonly tabs = new Map<string, ModelTab>();

	readonly terminals = new Map<string, ModelTerminal>();

	readonly closedTabs = new Set<string>();

	readonly seenTabs = new Set<string>();

	readonly names: { tab: string; title: string }[] = [];

	readonly starts: ModelStart[] = [];

	splitChoices: number[] = [];

	closeBeforeListingItsTab: string | undefined;

	private next = 0;

	constructor(display: Size) {
		this.display = display;
		this.tabs.set(this.parentTab, { space: PARENT_SPACE, first: PARENT_TERMINAL, ops: [] });
		this.seenTabs.add(this.parentTab);
		this.terminals.set(PARENT_TERMINAL, { tab: this.parentTab, reported: display, drawn: true });
	}

	panes(tab: string) {
		const entry = this.tabs.get(tab);

		if (!entry) return [];
		const panes = [{ terminal: entry.first, cols: this.display.cols }];

		for (const op of entry.ops) {
			if (op.kind === "split") {
				const halved = panes[op.at];
				const half = Math.max(1, Math.floor((halved.cols - SPLIT_COST_COLUMNS) / 2));

				panes.splice(op.at + 1, 0, { terminal: op.terminal, cols: half });
				halved.cols = half;
				continue;
			}

			if (op.kind === "drag") {
				const left = panes[op.at];
				const right = panes[op.at + 1];

				if (left && right) {
					const moved = Math.max(1 - right.cols, Math.min(op.cols, left.cols - 1));

					left.cols -= moved;
					right.cols += moved;
				}

				continue;
			}

			const at = panes.findIndex((pane) => pane.terminal === op.terminal);
			const [gone] = panes.splice(at, 1);
			const neighbor = panes[at - 1] ?? panes[at];

			if (neighbor) neighbor.cols += gone.cols + SPLIT_COST_COLUMNS;
		}

		return panes.map((pane) => ({ terminal: pane.terminal, size: { cols: pane.cols, rows: this.display.rows } }));
	}

	trueSize(terminal: string) {
		const facts = this.terminals.get(terminal);

		return facts && this.panes(facts.tab).find((pane) => pane.terminal === terminal)?.size;
	}

	redraw(tab: string) {
		for (const pane of this.panes(tab)) {
			const facts = this.terminals.get(pane.terminal);

			if (facts) {
				facts.reported = pane.size;
				facts.drawn = true;
			}
		}
	}

	resize(display: Size) {
		this.display = display;

		for (const [terminal, facts] of this.terminals) {
			if (facts.drawn) facts.reported = this.trueSize(terminal);
		}
	}

	drag(tab: string, at: number, cols: number) {
		const entry = this.tabs.get(tab);
		const panes = this.panes(tab);

		if (!entry || panes.length < 2) return;
		const divider = at % (panes.length - 1);

		entry.ops.push({ kind: "drag", at: divider, cols });

		for (const pane of this.panes(tab).slice(divider, divider + 2)) {
			const facts = this.terminals.get(pane.terminal);

			if (facts) {
				facts.reported = pane.size;
				facts.drawn = true;
			}
		}
	}

	moveParentTab(space: string) {
		const entry = this.tabs.get(this.parentTab);

		if (entry) entry.space = space;
	}

	spaceOf(tab: string) {
		return this.tabs.get(tab)?.space;
	}

	close(terminal: string) {
		const facts = this.terminals.get(terminal);
		const entry = facts && this.tabs.get(facts.tab);

		if (!facts || !entry || terminal === PARENT_TERMINAL) return;
		const alone = this.panes(facts.tab).length === 1;

		this.terminals.delete(terminal);

		if (alone) {
			this.tabs.delete(facts.tab);
			this.closedTabs.add(facts.tab);

			return;
		}

		entry.ops.push({ kind: "close", terminal });
	}

	addForeign(tab: string) {
		this.next += 1;

		return this.place(`f${this.next}`, tab, "last");
	}

	core() {
		return {
			requireCallerTerminal: () => PARENT_TERMINAL,
			findShownAncestor: () => this.facts(PARENT_TERMINAL),
			getHerdrCoreTerminal: (terminal) => this.facts(terminal),
			isHerdrCoreTerminalMissing: (error) => error instanceof MissingTerminal,
			listHerdrCoreTerminalsInTab: (tab) => {
				const doomed = this.closeBeforeListingItsTab;

				if (doomed && this.terminals.get(doomed)?.tab === tab) {
					this.close(doomed);
					this.closeBeforeListingItsTab = undefined;
				}

				return this.panes(tab).map((pane) => pane.terminal);
			},
			startHerdrCoreChild: (start) => this.start(start),
			nameHerdrAppTabWhenShown: async (tab, title) => {
				this.names.push({ tab, title });
			},
		} satisfies PlacementCore;
	}

	private facts(terminal: string) {
		const facts = this.terminals.get(terminal);

		if (!facts) throw new MissingTerminal(`no terminal ${terminal}`);
		const reported = facts.reported ?? HEADLESS_DEFAULT;

		return {
			address: terminal,
			parent: terminal === PARENT_TERMINAL ? undefined : PARENT_TERMINAL,
			state: "live",
			appTab: { space: this.spaceOf(facts.tab) ?? PARENT_SPACE, tab: facts.tab },
			cols: reported.cols,
			rows: reported.rows,
			pid: undefined,
		} satisfies HerdrCoreTerminal;
	}

	private start(start: HerdrCoreChildStart) {
		if (!start.appTab) throw new Error("the model places only shown children");
		this.next += 1;

		const { space, tab } = start.appTab;

		return this.place(`c${this.next}`, tab, tab === this.parentTab ? "last" : "chosen", space);
	}

	private place(terminal: string, tab: string, target: "last" | "chosen", space = this.spaceOf(tab)) {
		const entry = this.tabs.get(tab);
		const reopened = this.closedTabs.has(tab);

		this.terminals.set(terminal, { tab, reported: undefined, drawn: false });

		if (!entry) {
			this.tabs.set(tab, { space: space ?? PARENT_SPACE, first: terminal, ops: [] });
			this.seenTabs.add(tab);
			this.starts.push({ terminal, tab, halvedBefore: undefined, reopened });

			return terminal;
		}

		if (space !== entry.space)
			throw new Error(`placed a child of space ${space} into tab ${tab} of space ${entry.space}`);
		const panes = this.panes(tab);
		const choice = target === "chosen" ? this.splitChoices.shift() : undefined;
		const at = choice === undefined ? panes.length - 1 : choice % panes.length;

		entry.ops.push({ kind: "split", at, terminal });
		this.starts.push({ terminal, tab, halvedBefore: panes[at].size, reopened });

		return terminal;
	}
}
