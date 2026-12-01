import * as fc from "fast-check";
import type * as Placement from "../../src/mux/herdr-core-placement.ts";
import type { HerdrPlacementPolicy } from "../../src/mux/herdr-placement-policy.ts";
import type { SurfaceOwner } from "../../src/types.ts";
import { HerdrAppModel, PARENT_SPACE, PARENT_TAB, PARENT_TERMINAL, type Size } from "../support/herdr-app-model.ts";
import { assert, describe, it } from "../support/index.ts";

const MIN_COLUMNS = 50;

const MIN_ROWS = 12;

const DISPLAYS: Size[] = [
	{ cols: 144, rows: 38 },
	{ cols: 216, rows: 44 },
	{ cols: 90, rows: 30 },
	{ cols: 300, rows: 50 },
	{ cols: 120, rows: 11 },
	{ cols: 202, rows: 60 },
];

const SPACES = [PARENT_SPACE, "other-space"];

// WARNING: each query is a separate evaluation of the module, as Pi's /reload makes; the grouped state must carry over.
const evaluations: (typeof Placement)[] = await Promise.all(
	[1, 2, 3, 4].map(
		(generation) =>
			import(new URL(`../../src/mux/herdr-core-placement.ts?property=${generation}`, import.meta.url).href),
	),
);

const layoutEvent = fc.oneof(
	{
		weight: 14,
		arbitrary: fc.record({
			kind: fc.constant("launch" as const),
			auto: fc.boolean(),
		}),
	},
	{ weight: 2, arbitrary: fc.record({ kind: fc.constant("close" as const), pick: fc.nat() }) },
	{ weight: 3, arbitrary: fc.record({ kind: fc.constant("close-before-listing" as const), pick: fc.nat() }) },
	{ weight: 3, arbitrary: fc.record({ kind: fc.constant("redraw" as const), pick: fc.nat() }) },
	{ weight: 1, arbitrary: fc.record({ kind: fc.constant("resize" as const), display: fc.constantFrom(...DISPLAYS) }) },
	{ weight: 1, arbitrary: fc.record({ kind: fc.constant("foreign" as const), pick: fc.nat() }) },
	{
		weight: 4,
		arbitrary: fc.record({
			kind: fc.constant("drag" as const),
			pick: fc.nat(),
			at: fc.nat(),
			cols: fc.integer({ min: -60, max: 60 }),
		}),
	},
	{ weight: 1, arbitrary: fc.record({ kind: fc.constant("reload" as const) }) },
	{ weight: 2, arbitrary: fc.record({ kind: fc.constant("space" as const), pick: fc.nat({ max: 1 }) }) },
	{
		weight: 1,
		arbitrary: fc.record({ kind: fc.constant("owner" as const), pick: fc.nat({ max: 2 }), release: fc.boolean() }),
	},
);

type LayoutEvent = typeof layoutEvent extends fc.Arbitrary<infer Event> ? Event : never;

let runs = 0;

const exercised = { parentSplits: 0, sharedJoins: 0, freshTabs: 0, groupsInOtherSpace: 0 };

function groupTitle(owner: SurfaceOwner, number: number) {
	const base = `${owner.title ?? "Pi"} agents`;

	return number > 1 ? `${base} ${number}` : base;
}

async function settleRenames() {
	await new Promise((resolve) => setImmediate(resolve));
}

function pick<T>(items: readonly T[], index: number) {
	return items.length === 0 ? undefined : items[index % items.length];
}

class Run {
	readonly model: HerdrAppModel;

	readonly owners: SurfaceOwner[];

	readonly childOwner = new Map<string, string>();

	readonly groupsFormed = new Map<string, number>();

	readonly releases = new Map<string, number>();

	readonly groupNames = new Map<string, string>();

	owner: SurfaceOwner;

	evaluation = 0;

	readonly mixAuto: boolean;

	constructor(display: Size, choices: number[], mixAuto: boolean) {
		this.mixAuto = mixAuto;
		runs += 1;
		process.env.PI_SUBAGENT_SESSION = `grouped-property-${runs}`;
		this.model = new HerdrAppModel(display);
		this.model.splitChoices = [...choices];
		this.owners = [0, 1, 2].map((index) => ({
			sessionId: `run-${runs}-owner-${index}`,
			title: index === 0 ? "Main" : undefined,
		}));
		this.owner = this.owners[0];
	}

	get placement() {
		return evaluations[this.evaluation];
	}

	liveChildren() {
		return [...this.model.terminals.keys()].filter((terminal) => terminal !== PARENT_TERMINAL);
	}

	apply(event: LayoutEvent) {
		switch (event.kind) {
			case "launch":
				this.launch(this.mixAuto && event.auto ? "auto" : "grouped");
				break;
			case "close": {
				const terminal = pick(this.liveChildren(), event.pick);

				if (terminal) this.model.close(terminal);
				break;
			}

			case "close-before-listing":
				this.model.closeBeforeListingItsTab = pick(this.liveChildren(), event.pick);
				break;
			case "redraw": {
				const tab = pick([...this.model.tabs.keys()], event.pick);

				if (tab) this.model.redraw(tab);
				break;
			}

			case "drag": {
				const tab = pick([...this.model.tabs.keys()], event.pick);

				if (tab) this.model.drag(tab, event.at, event.cols);
				break;
			}

			case "resize":
				this.model.resize(event.display);
				break;

			case "foreign": {
				const tab = pick([...this.model.tabs.keys()], event.pick);

				if (tab) this.model.addForeign(tab);
				break;
			}

			case "reload":
				this.evaluation = Math.min(this.evaluation + 1, evaluations.length - 1);
				break;
			case "space":
				this.model.moveParentTab(SPACES[event.pick]);
				break;
			case "owner":
				if (event.release) {
					this.placement.releaseGroupedPlacement(this.owner.sessionId);
					this.releases.set(this.owner.sessionId, (this.releases.get(this.owner.sessionId) ?? 0) + 1);
				}

				this.owner = this.owners[event.pick];
				break;
		}
	}

	launch(policy: HerdrPlacementPolicy) {
		const seenBefore = new Set(this.model.seenTabs);

		const terminal = this.placement.createHerdrCoreChildSurface(
			"child",
			{ policy, owner: this.owner, parentClosePolicy: "terminate" },
			this.model.core(),
		);

		const start = this.model.starts.at(-1);
		assert.equal(start?.terminal, terminal, "the launch started one terminal");
		assert.ok(!start.reopened, `${policy} reopened the closed tab ${start.tab}`);

		if (policy === "auto") {
			assert.ok(start.tab === PARENT_TAB || !seenBefore.has(start.tab), `auto joined the existing tab ${start.tab}`);
		}

		if (policy === "grouped" && start.halvedBefore) {
			const drawn = this.model.trueSize(terminal);
			assert.ok(
				drawn && drawn.cols >= MIN_COLUMNS && drawn.rows >= MIN_ROWS,
				`grouped split a ${start.halvedBefore.cols}x${start.halvedBefore.rows} pane in ${start.tab} into ${drawn?.cols}x${drawn?.rows} halves`,
			);
		}

		if (policy === "grouped") {
			if (start.tab === PARENT_TAB) exercised.parentSplits += 1;
			else if (start.halvedBefore) exercised.sharedJoins += 1;
			else exercised.freshTabs += 1;
		}

		if (start.tab === PARENT_TAB) return;
		this.childOwner.set(terminal, this.owner.sessionId);

		if (policy === "grouped" && start.halvedBefore && this.model.panes(start.tab).length === 2) {
			const space = this.model.spaceOf(start.tab);
			const key = `${this.owner.sessionId}\0${this.releases.get(this.owner.sessionId) ?? 0}\0${space}`;
			const number = (this.groupsFormed.get(key) ?? 0) + 1;

			this.groupsFormed.set(key, number);
			this.groupNames.set(start.tab, groupTitle(this.owner, number));

			if (space !== PARENT_SPACE) exercised.groupsInOtherSpace += 1;
		}

		const owners = new Set(this.model.panes(start.tab).flatMap((pane) => this.childOwner.get(pane.terminal) ?? []));
		assert.ok(owners.size === 1, `tab ${start.tab} holds children of ${[...owners].join(", ")}`);
	}

	async checkGroupNames() {
		await settleRenames();

		for (const [tab, title] of this.groupNames) {
			const shown = this.model.names.findLast((name) => name.tab === tab)?.title;
			assert.equal(shown, title, `tab ${tab} in ${this.model.spaceOf(tab)} shows ${shown}`);
		}
	}
}

void describe("grouped placement against a model of the Herdr app's layout", () => {
	void it("on a 144-column parent, a burst of five children splits the parent's tab once, then fills shared tabs of two (the app's split costs 2 columns)", () => {
		delete process.env.PI_SUBAGENT_HERDR_MIN_COLUMNS;
		delete process.env.PI_SUBAGENT_HERDR_MIN_ROWS;
		const run = new Run({ cols: 144, rows: 38 }, [], false);

		for (let child = 0; child < 5; child++) {
			run.launch("grouped");

			for (const tab of run.model.tabs.keys()) run.model.redraw(tab);
		}

		const tabs = run.model.starts.map((start) => start.tab);
		assert.equal(tabs[0], PARENT_TAB);
		assert.deepEqual(
			[tabs[1] === tabs[2], tabs[3] === tabs[4], tabs[2] === tabs[3], tabs[1] === PARENT_TAB],
			[true, true, false, false],
			tabs.join(" "),
		);
		assert.deepEqual(run.model.trueSize("c1"), { cols: 71, rows: 38 });
	});

	void it("never halves a pane under the minimum, reopens a closed tab or mixes owners in a tab, numbers group names per owner and space, and auto never joins an overflow tab", async () => {
		delete process.env.PI_SUBAGENT_HERDR_MIN_COLUMNS;
		delete process.env.PI_SUBAGENT_HERDR_MIN_ROWS;
		delete process.env.PI_SUBAGENT_HERDR_PLACEMENT;

		await fc.assert(
			fc.asyncProperty(
				fc.constantFrom(...DISPLAYS),
				fc.array(layoutEvent, { minLength: 1, maxLength: 40 }),
				fc.array(fc.nat({ max: 7 }), { maxLength: 40 }),
				fc.boolean(),
				async (display, events, choices, mixAuto) => {
					const run = new Run(display, choices, mixAuto);

					for (const event of events) run.apply(event);
					await run.checkGroupNames();
				},
			),
			{ numRuns: 5000 },
		);
		assert.ok(
			exercised.parentSplits > 0 &&
				exercised.sharedJoins > 0 &&
				exercised.freshTabs > 0 &&
				exercised.groupsInOtherSpace > 0,
			JSON.stringify(exercised),
		);
	});
});

function launchOn(
	model: HerdrAppModel,
	placement: typeof Placement,
	owner: SurfaceOwner,
	policy: HerdrPlacementPolicy,
	name = "child",
	core = model.core(),
) {
	const terminal = placement.createHerdrCoreChildSurface(name, { policy, owner, parentClosePolicy: "terminate" }, core);

	return model.starts.find((start) => start.terminal === terminal);
}

function freshModel(display: Size) {
	delete process.env.PI_SUBAGENT_HERDR_MIN_COLUMNS;
	delete process.env.PI_SUBAGENT_HERDR_MIN_ROWS;
	runs += 1;
	process.env.PI_SUBAGENT_SESSION = `grouped-regression-${runs}`;

	return new HerdrAppModel(display);
}

function regressionOwner(title?: string) {
	runs += 1;

	return { sessionId: `regression-owner-${runs}`, title } satisfies SurfaceOwner;
}

function shrinkAfterOverflow(placement: typeof Placement) {
	const model = freshModel({ cols: 144, rows: 38 });
	const owner = regressionOwner("Geo");
	const first = launchOn(model, placement, owner, "grouped");
	const overflow = launchOn(model, placement, owner, "grouped");

	model.drag(PARENT_TAB, 0, -40);
	model.resize({ cols: 90, rows: 38 });
	assert.deepEqual(
		[first?.tab, model.trueSize(PARENT_TERMINAL)?.cols, model.trueSize("c1")?.cols],
		[PARENT_TAB, 84, 4],
	);

	return { model, owner, overflowTab: overflow?.tab };
}

void describe("grouped placement regressions on the model of the Herdr app", () => {
	void it("keeps a 144-column parent whole at a minimum of 72 columns, since the app draws its halves 71 wide, and splits it at 71", () => {
		for (const [minimum, split] of [
			["72", false],
			["71", true],
		] as const) {
			const model = freshModel({ cols: 144, rows: 38 });
			process.env.PI_SUBAGENT_HERDR_MIN_COLUMNS = minimum;
			const start = launchOn(model, evaluations[0], regressionOwner(), "grouped");

			assert.equal(start?.tab === PARENT_TAB, split, `minimum ${minimum}`);

			if (split) assert.deepEqual(model.trueSize(PARENT_TERMINAL), { cols: 71, rows: 38 });
		}

		delete process.env.PI_SUBAGENT_HERDR_MIN_COLUMNS;
	});

	void it("after the parent's tab shrank to 84 + 4 and Pi reloaded, gives the next child a new tab instead of halving the 90-column overflow pane", () => {
		const { model, owner, overflowTab } = shrinkAfterOverflow(evaluations[0]);
		const next = launchOn(model, evaluations[1], owner, "grouped");

		assert.ok(next && next.tab !== overflowTab && next.tab !== PARENT_TAB && !next.halvedBefore, JSON.stringify(next));
	});

	void it("after the parent's tab shrank to 84 + 4 and an auto child was placed, gives the next grouped child a new tab instead of halving the overflow pane", () => {
		const { model, owner, overflowTab } = shrinkAfterOverflow(evaluations[0]);

		launchOn(model, evaluations[0], owner, "auto");
		const next = launchOn(model, evaluations[0], owner, "grouped");

		assert.ok(next && next.tab !== overflowTab && next.tab !== PARENT_TAB && !next.halvedBefore, JSON.stringify(next));
	});

	void it("does not split the tab of a parent that reports herdr-core's undrawn 200x120 default, though its pane is 90 columns", () => {
		const model = freshModel({ cols: 90, rows: 38 });
		const parent = model.terminals.get(PARENT_TERMINAL);

		assert.ok(parent);
		parent.drawn = false;
		parent.reported = undefined;
		const start = launchOn(model, evaluations[0], regressionOwner(), "grouped");

		assert.ok(start && start.tab !== PARENT_TAB, JSON.stringify(start));
	});

	void it("names a shared tab after its group even when the singleton rename from before /reload lands late", async () => {
		const model = freshModel({ cols: 144, rows: 38 });
		const owner = regressionOwner("Build");
		const heldRenames: (() => void)[] = [];
		const applied: string[] = [];

		const core = {
			...model.core(),
			nameHerdrAppTabWhenShown: async (_tab: string, title: string) => {
				if (title === "second") {
					await new Promise<void>((resolve) => {
						heldRenames.push(resolve);
					});
				}

				applied.push(title);
			},
		};

		launchOn(model, evaluations[0], owner, "grouped", "first", core);
		launchOn(model, evaluations[0], owner, "grouped", "second", core);
		await settleRenames();
		launchOn(model, evaluations[1], owner, "grouped", "third", core);
		await settleRenames();
		assert.equal(heldRenames.length, 1, "the singleton rename is still in flight");

		for (const land of heldRenames) land();
		await settleRenames();

		assert.deepEqual(applied, ["second", "Build agents"]);
		assert.equal(globalThis.piSubagentsGroupedPlacementV3?.tabRenames.size, 0, "settled rename chains are dropped");
	});

	void it("after the parent's tab moves to another space and back, joins the shared tab it left there and numbers groups per space", async () => {
		const model = freshModel({ cols: 144, rows: 38 });
		const owner = regressionOwner("Main");
		const launch = () => launchOn(model, evaluations[0], owner, "grouped");

		launch();
		const left = launch();
		model.moveParentTab("other-space");
		const away = launch();
		model.moveParentTab(PARENT_SPACE);
		const back = launch();
		model.moveParentTab("other-space");
		const awayAgain = launch();
		await settleRenames();

		assert.equal(back?.tab, left?.tab);
		assert.equal(awayAgain?.tab, away?.tab);
		assert.equal(model.spaceOf(away?.tab ?? ""), "other-space");
		const finalName = (tab: string | undefined) => model.names.findLast((name) => name.tab === tab)?.title;
		assert.deepEqual([finalName(left?.tab), finalName(away?.tab)], ["Main agents", "Main agents"]);
	});
});
