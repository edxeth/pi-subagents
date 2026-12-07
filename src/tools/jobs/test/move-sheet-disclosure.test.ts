import { assert, describe, it } from "../../../../test/support/index.ts";
import type { ListedJob } from "../jobs-tree.ts";
import { harness, job, KEYS, NOW, owner, settled } from "./jobs-overlay.fixture.ts";

const BUILDER = owner("api-builder", 1);

const LIMIT =
	"It keeps running as a job of api-builder, which gets its exit message. It cannot be stopped from here, and without exec_command api-builder cannot stop it either: it ends by itself, at its own timeout, or with api-builder.";

function childCall() {
	return {
		...job("toolu_02", "running", NOW, BUILDER),
		title: undefined,
		command: "make all",
		logPath: "",
		plainStop: true,
		foreground: { callId: "toolu_02", runId: undefined, nested: false, invocation: "0123456789abcdef0123456789abcdef" },
	} satisfies ListedJob;
}

function sheetOn(columns: number, rows: number) {
	const view = harness({ columns, rows, members: [{ owner: BUILDER, running: true, jobs: [childCall()] }] });

	view.press("b");

	return view;
}

function showsLimit(view: ReturnType<typeof harness>) {
	return view.text().replace(/\s+/g, " ").includes(LIMIT);
}

void describe("the move sheet never hides its limit while Enter moves (review F12)", () => {
	void it("keeps the whole limit in view beside a long draft, giving up the editor's upper rows", () => {
		const view = sheetOn(60, 20);

		view.type(Array.from({ length: 120 }, (_, index) => `word${index} `).join(""));
		assert.ok(showsLimit(view), view.text());
		assert.match(view.text(), /word119/, "the draft's end, where the cursor is, stays");
		view.press(KEYS.enter);
		assert.equal(view.moves.length, 1);
	});

	void it("keeps the limit on a short terminal by dropping the title first, and moves", () => {
		const view = sheetOn(60, 18);
		const text = view.text();

		assert.ok(showsLimit(view), text);
		assert.doesNotMatch(text, /Move to the background make all/, "the title gave way first");
		view.press(KEYS.enter);
		assert.equal(view.moves.length, 1);
	});

	void it("moves nothing on a terminal too short for the limit, and says why", async () => {
		const view = sheetOn(44, 14);

		assert.equal(showsLimit(view), false);
		view.press(KEYS.enter);
		await settled();
		assert.deepEqual(view.moves, []);
		assert.match(view.text(), /Not moved: make the terminal taller/);
	});
});
