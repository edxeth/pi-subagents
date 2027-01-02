import * as fc from "fast-check";
import { visibleWidth } from "@earendil-works/pi-tui";
import { assert, describe, it } from "../../../test/support/index.ts";
import { LIST_TABS } from "../list-tabs.ts";
import type { ListTabId, OverlayItem, Theme } from "../overlay-state.ts";
import { type ItemList, renderList, scrollToSelection } from "../render-list.ts";

const THEME: Theme = { fg: (_tone, text) => text, bg: (_color, text) => text, bold: (text) => text };

function listItem(activity: string, fields: Partial<OverlayItem> = {}) {
	const item: OverlayItem = {
		id: "bench",
		icon: "●",
		iconColor: "accent",
		name: "bench-pilot-worker",
		stats: [],
		activity,
		detailSections: [],
		action: { kind: "kill", asks: "note-and-wake", kill: async () => {} },
		...fields,
	};

	return item;
}

function listOf(item: OverlayItem, tab: ListTabId) {
	const list: ItemList = { tab: LIST_TABS[tab], items: [item], selectedIndex: 0, scroll: 0 };

	return list;
}

const activity = fc
	.array(fc.stringMatching(/^[a-z漢]{1,14}$/), { minLength: 1, maxLength: 40 })
	.map((words) => words.join(" "));

void describe("overlay list rows", () => {
	void it("ends a running item's activity with its step time, cutting the text to keep the time whole", () => {
		const item = listItem("word ".repeat(40).trim(), { activityElapsed: "12m 40s" });
		const rows = renderList(listOf(item, "running"), THEME, 60, 50).map((row) => row.trimEnd());

		assert.match(rows.at(-1) ?? "", /^ {4}word .*… · 12m 40s$/);
		assert.ok(
			rows.every((row) => visibleWidth(row) <= 60),
			rows.join("\n"),
		);
	});

	void it("keeps the step time whole on a narrow list by cutting the activity to its first cell", () => {
		const item = listItem("codemode…", { activityElapsed: "2m 5s" });
		const rows = renderList(listOf(item, "running"), THEME, 15, 20).map((row) => row.trimEnd());

		assert.equal(rows.at(-1), "    … · 2m 5s");
	});

	void it("counts exactly the rows an item draws, at any width, so scrolling keeps the selection in view", () => {
		fc.assert(
			fc.property(
				activity,
				fc.option(fc.constantFrom("0s", "45s", "12m 40s", "999m 59s"), { nil: undefined }),
				fc.constantFrom<string[]>([], ["3 tools", "54m 19s"]),
				fc.constantFrom<ListTabId>("running", "completed", "agents"),
				fc.integer({ min: 1, max: 160 }),
				(text, elapsed, stats, tab, width) => {
					const item = listItem(text, { activityElapsed: elapsed, stats });
					const drawn = renderList(listOf(item, tab), THEME, width, 1000);

					const secondSelected = { ...listOf(item, tab), items: [item, item], selectedIndex: 1 };

					assert.equal(scrollToSelection(secondSelected, width, 1), 2 * drawn.length - 1);

					const tail = ` · ${elapsed}`;
					const previewCells = width - 2 - 4;

					if (elapsed !== undefined && visibleWidth(tail) <= previewCells) {
						assert.ok(drawn.at(-1)?.trimEnd().endsWith(tail), `the time fits ${previewCells} cells: ${drawn.at(-1)}`);
					}
				},
			),
		);
	});
});
