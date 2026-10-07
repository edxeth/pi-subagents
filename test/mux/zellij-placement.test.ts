import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { zellijPlacementGroupId } from "../../src/mux/zellij-anchor-state.ts";
import {
	canSplitZellijPaneInDirection,
	resolveZellijPlacementPolicy,
	selectLiveOwnedZellijAnchor,
	selectZellijFirstPlacement,
	type ZellijPaneSnapshot,
} from "../../src/mux/zellij-placement.ts";

/** A parent pane snapshot with id 10 (the suite's canonical parent id) and overrides. */
function parentPane(overrides: Partial<ZellijPaneSnapshot>): ZellijPaneSnapshot[] {
	return [pane({ id: 10, ...overrides })];
}

/** A live Zellij terminal pane record with neutral defaults and test overrides. */
function pane(overrides: Partial<ZellijPaneSnapshot>): ZellijPaneSnapshot {
	return {
		id: 1,
		is_plugin: false,
		is_floating: false,
		is_selectable: true,
		exited: false,
		pane_rows: 30,
		pane_columns: 120,
		tab_id: 1,
		...overrides,
	};
}

void describe("zellij placement", () => {
	void it("scopes owned anchor ids to one parent runtime", () => {
		assert.notEqual(
			zellijPlacementGroupId("parent", 7, "right-stack", "runtime-a"),
			zellijPlacementGroupId("parent", 7, "right-stack", "runtime-b"),
		);
	});

	void it("scopes owned anchor ids by effective placement policy", () => {
		assert.notEqual(
			zellijPlacementGroupId("parent", 7, "right-stack", "runtime-a"),
			zellijPlacementGroupId("parent", 7, "down-stack", "runtime-a"),
		);
	});

	void it("resolves supported operator policies and rejects invalid values", () => {
		assert.equal(resolveZellijPlacementPolicy(undefined), "auto");
		assert.equal(resolveZellijPlacementPolicy("right-stack"), "right-stack");
		assert.equal(resolveZellijPlacementPolicy("down-stack"), "down-stack");
		assert.equal(resolveZellijPlacementPolicy("floating"), "floating");
		assert.equal(resolveZellijPlacementPolicy("tab-stack"), "tab-stack");
		assert.throws(() => resolveZellijPlacementPolicy("largest-pane"), /PI_SUBAGENT_ZELLIJ_PLACEMENT.*largest-pane/);
	});

	void it("checks explicit split directions against Pi's usable minimum", () => {
		assert.equal(canSplitZellijPaneInDirection(pane({ pane_rows: 20, pane_columns: 100 }), "right", 50, 10), true);
		assert.equal(canSplitZellijPaneInDirection(pane({ pane_rows: 20, pane_columns: 99 }), "right", 50, 10), false);
		assert.equal(canSplitZellijPaneInDirection(pane({ pane_rows: 20, pane_columns: 50 }), "down", 50, 10), true);
		assert.equal(canSplitZellijPaneInDirection(pane({ pane_rows: 19, pane_columns: 50 }), "down", 50, 10), false);
	});

	void it("places the first right-stack child beside the parent, never a foreign pane", () => {
		const panes = [
			pane({ id: 10, pane_rows: 40, pane_columns: 120 }),
			pane({ id: 11, pane_rows: 100, pane_columns: 300 }),
		];

		assert.deepEqual(selectZellijFirstPlacement(panes, 10, "right-stack"), {
			mode: "split",
			parentPaneId: 10,
			tabId: 1,
			direction: "right",
		});
	});

	void it("supports down-stack and automatic parent-only direction selection", () => {
		const tallParent = pane({ id: 10, pane_rows: 60, pane_columns: 100 });
		assert.deepEqual(selectZellijFirstPlacement([tallParent], 10, "down-stack"), {
			mode: "split",
			parentPaneId: 10,
			tabId: 1,
			direction: "down",
		});
		assert.deepEqual(selectZellijFirstPlacement([tallParent], 10, "auto"), {
			mode: "split",
			parentPaneId: 10,
			tabId: 1,
			direction: "down",
		});
	});

	void it("falls back to a dedicated tab when the requested split is too small", () => {
		const smallParent = pane({ id: 10, pane_rows: 18, pane_columns: 90 });
		assert.deepEqual(selectZellijFirstPlacement([smallParent], 10, "right-stack"), { mode: "tab" });
		assert.deepEqual(selectZellijFirstPlacement([smallParent], 10, "down-stack"), { mode: "tab" });
		assert.deepEqual(selectZellijFirstPlacement([smallParent], 10, "auto"), {
			mode: "tab",
		});
	});

	void it("keeps the hard internal size floor even when the caller lowers the Pi minimums", () => {
		// PI_SUBAGENT_ZELLIJ_MIN_COLUMNS/ROWS=1 is a legal caller setting (positiveInteger
		// floor), so with the Pi minimums lowered the internal Zellij 5x5 floor and the
		// strict twice-minimum checks become the only remaining guards.
		assert.deepEqual(selectZellijFirstPlacement(parentPane({ pane_columns: 3, pane_rows: 30 }), 10, "auto", 1, 1), {
			mode: "tab",
		});
		assert.deepEqual(selectZellijFirstPlacement(parentPane({ pane_columns: 5, pane_rows: 30 }), 10, "auto", 1, 1), {
			mode: "split",
			parentPaneId: 10,
			tabId: 1,
			direction: "down",
		});
		assert.deepEqual(selectZellijFirstPlacement(parentPane({ pane_columns: 30, pane_rows: 10 }), 10, "auto", 1, 1), {
			mode: "split",
			parentPaneId: 10,
			tabId: 1,
			direction: "right",
		});
		assert.deepEqual(selectZellijFirstPlacement(parentPane({ pane_columns: 30, pane_rows: 11 }), 10, "auto", 1, 1), {
			mode: "split",
			parentPaneId: 10,
			tabId: 1,
			direction: "down",
		});
		assert.deepEqual(selectZellijFirstPlacement(parentPane({ pane_columns: 10, pane_rows: 10 }), 10, "auto", 1, 1), {
			mode: "tab",
		});
	});

	void it("keeps the Zellij 5-row floor and selects the boundary direction exactly", () => {
		// rows=5 sits exactly on the internal floor: splitting right stays legal.
		const floorParent = [pane({ id: 10, pane_columns: 30, pane_rows: 5 })];
		assert.deepEqual(selectZellijFirstPlacement(floorParent, 10, "auto", 1, 1), {
			mode: "split",
			parentPaneId: 10,
			tabId: 1,
			direction: "right",
		});
		// rows=4 is below the internal floor: tab, even with caller minimums lowered to 1.
		const subFloorParent = [pane({ id: 10, pane_columns: 100, pane_rows: 4 })];
		assert.deepEqual(selectZellijFirstPlacement(subFloorParent, 10, "auto", 1, 1), {
			mode: "tab",
		});
	});

	void it("requires at least minRows rows to split right", () => {
		// Exactly minRows rows: still legal (strictly-less mutants must fail here).
		assert.equal(canSplitZellijPaneInDirection(pane({ pane_rows: 10, pane_columns: 100 }), "right", 50, 10), true);
	});

	void it("anchors to the pane whose id matches the parent, not the first pane", () => {
		const smallSibling = pane({ id: 11, pane_columns: 3, pane_rows: 30 });
		const bigParent = pane({ id: 10, pane_columns: 100, pane_rows: 40 });

		assert.deepEqual(selectZellijFirstPlacement([smallSibling, bigParent], 10, "auto"), {
			mode: "split",
			parentPaneId: 10,
			tabId: 1,
			direction: "down",
		});
	});

	void it("falls back to a tab when the parent pane is missing or has no tab id", () => {
		assert.deepEqual(selectZellijFirstPlacement([], 10, "auto"), { mode: "tab" });
		assert.deepEqual(
			selectZellijFirstPlacement([pane({ id: 10, tab_id: undefined, pane_rows: 40, pane_columns: 100 })], 10, "auto"),
			{
				mode: "tab",
			},
		);
	});

	void it("treats missing geometry as unusable for split decisions", () => {
		assert.equal(canSplitZellijPaneInDirection(pane({ pane_columns: undefined, pane_rows: 30 }), "down", 1, 1), false);
		assert.equal(
			canSplitZellijPaneInDirection(pane({ pane_rows: undefined, pane_columns: 100 }), "right", 1, 1),
			false,
		);
	});

	void it("prefers the owned pane whose tab matches the expected tab", () => {
		const panes = [pane({ id: 31, tab_id: 1 }), pane({ id: 32, tab_id: 2 })];

		assert.deepEqual(selectLiveOwnedZellijAnchor(panes, [31, 32], 1), panes[0]);
	});

	void it("plans floating and tab-stack without inspecting unrelated panes", () => {
		const parent = pane({ id: 10 });
		assert.deepEqual(selectZellijFirstPlacement([parent], 10, "floating"), {
			mode: "floating",
			parentPaneId: 10,
			tabId: 1,
		});
		assert.deepEqual(selectZellijFirstPlacement([], 10, "tab-stack"), {
			mode: "tab",
		});
	});

	void it("reuses only live panes recorded as owned by the parent group", () => {
		const panes = [
			pane({ id: 10, pane_columns: 60 }),
			pane({ id: 20, pane_columns: 300 }),
			pane({ id: 31, pane_columns: 60 }),
			pane({ id: 32, pane_columns: 60, exited: true }),
		];

		assert.deepEqual(selectLiveOwnedZellijAnchor(panes, [32, 31]), panes[2]);
		assert.equal(selectLiveOwnedZellijAnchor(panes, [32, 99]), null);
	});

	void it("does not reuse floating, plugin, or unselectable panes as stack anchors", () => {
		const panes = [
			pane({ id: 31, is_floating: true }),
			pane({ id: 32, is_plugin: true }),
			pane({ id: 33, is_selectable: false }),
		];

		assert.equal(selectLiveOwnedZellijAnchor(panes, [31, 32, 33]), null);
	});
});
