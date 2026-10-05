import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { parseZellijPanes } from "../../src/mux/zellij-panes.ts";

void describe("zellij pane list decoding", () => {
	void it("decodes typed pane fields and leaves absent fields undefined", () => {
		const panes = parseZellijPanes(
			JSON.stringify([
				{ id: 3, is_plugin: false, pane_rows: 24, pane_columns: 80, tab_id: 2, title: "π", extra: "ignored" },
			]),
		);

		assert.deepEqual(panes, [
			{
				id: 3,
				is_plugin: false,
				is_floating: undefined,
				is_selectable: undefined,
				exited: undefined,
				pane_rows: 24,
				pane_columns: 80,
				tab_id: 2,
				tab_position: undefined,
				is_focused: undefined,
				terminal_command: undefined,
				pane_command: undefined,
				title: "π",
			},
		]);
	});

	void it("drops a field of the wrong type but keeps the pane", () => {
		const [pane] = parseZellijPanes(JSON.stringify([{ id: 4, pane_rows: "24", exited: "no", title: 7 }])) ?? [];

		assert.equal(pane.id, 4);
		assert.equal(pane.pane_rows, undefined);
		assert.equal(pane.exited, undefined);
		assert.equal(pane.title, undefined);
	});

	void it("skips entries that cannot match a pane id", () => {
		const panes = parseZellijPanes(JSON.stringify([null, 5, "pane", [], { title: "no id" }, { id: "6" }, { id: 7 }]));

		assert.deepEqual(
			panes?.map((pane) => pane.id),
			[7],
		);
	});

	void it("reports valid JSON that is not an array as undefined, and invalid JSON as a SyntaxError", () => {
		assert.equal(parseZellijPanes('{"id":1}'), undefined);
		assert.equal(parseZellijPanes("null"), undefined);
		assert.throws(() => parseZellijPanes("not json"), SyntaxError);
	});
});
