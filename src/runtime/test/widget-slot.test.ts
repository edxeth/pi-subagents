import { createWidgetSlot } from "../widget-slot.ts";
import { assert, describe, it } from "../../../test/support/index.ts";
import { recordingUi } from "../../../test/support/extension-context.ts";
import { rendererTheme } from "../../../test/support/theme.ts";

// WARNING: replays the setWidget calls as Pi's interactive mode keeps them: a set deletes the key and adds it back last, a clear deletes it.
function stack(ui: ReturnType<typeof recordingUi>) {
	const shown = new Map<string, true>();

	for (const { key, content } of ui.widgets) {
		shown.delete(key);

		if (content !== undefined) shown.set(key, true);
	}

	return [...shown.keys()];
}

const draw = () => ["line"];

void describe("panels above the editor keep a fixed order", () => {
	void it("puts the jobs panel above the agents panel when the agents panel was shown first", () => {
		const ui = recordingUi({ theme: rendererTheme() });
		const agents = createWidgetSlot("subagent-status");
		const jobs = createWidgetSlot("background-jobs");

		agents.show(ui, draw);
		jobs.show(ui, draw);
		assert.deepEqual(stack(ui), ["background-jobs", "subagent-status"]);

		jobs.clear();
		agents.clear();
	});

	void it("keeps the order when the jobs panel goes away and comes back", () => {
		const ui = recordingUi({ theme: rendererTheme() });
		const jobs = createWidgetSlot("background-jobs");
		const agents = createWidgetSlot("subagent-status");

		jobs.show(ui, draw);
		agents.show(ui, draw);
		jobs.clear();
		jobs.show(ui, draw);
		agents.show(ui, draw);
		assert.deepEqual(stack(ui), ["background-jobs", "subagent-status"]);

		agents.clear();
		assert.deepEqual(stack(ui), ["background-jobs"]);
		jobs.clear();
	});

	void it("leaves a forgotten panel alone, so a new session context does not get a stale one set again", () => {
		const ui = recordingUi({ theme: rendererTheme() });
		const agents = createWidgetSlot("subagent-status");
		const jobs = createWidgetSlot("background-jobs");

		agents.show(ui, draw);
		agents.forget();
		jobs.show(ui, draw);
		assert.equal(ui.widgets.filter((entry) => entry.key === "subagent-status").length, 1);

		jobs.clear();
	});
});
