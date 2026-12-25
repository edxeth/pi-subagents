import { writeFileSync } from "node:fs";
import { loadKeybindings } from "../../../keybindings/extension-keybindings.ts";
import {
	afterEach,
	assert,
	createTestDir,
	describe,
	it,
	join,
	usePrivateAgentDir,
} from "../../../../test/support/index.ts";
import { harness, job, KEYS, NOW } from "./jobs-overlay.fixture.ts";

usePrivateAgentDir();

// WARNING: Enter and Ctrl+O are keys Pi keeps from extensions by default; this Pi setup moves them, so pi-subagents takes them.
const PI_KEYS_MOVED = {
	"tui.input.submit": "ctrl+enter",
	"tui.select.confirm": "ctrl+enter",
	"app.tools.expand": "ctrl+shift+o",
};

function closeWith(key: string) {
	const dir = process.env.PI_CODING_AGENT_DIR ?? "";

	writeFileSync(join(dir, "keybindings.json"), JSON.stringify(PI_KEYS_MOVED));
	writeFileSync(join(dir, "pi-subagents.json"), JSON.stringify({ keybindings: { "jobs.list.toggle": key } }));
	assert.deepEqual(loadKeybindings().issues, []);
}

function longCommandView() {
	const command = Array.from({ length: 80 }, (_, index) => `echo step-${index}`).join("\n");

	return harness({ own: [{ ...job("j-0001", "running", NOW - 5000), command }], rows: 30 });
}

// WARNING: review F10: a configured jobs.list.toggle key closes /jobs only when no control of the overlay and no focused text field used it.
void describe("/jobs overlay: a configured jobs.list.toggle key and the overlay's own controls", () => {
	afterEach(() => {
		process.env.PI_CODING_AGENT_DIR = createTestDir();
		loadKeybindings();
	});

	void it("opens a job with Enter when jobs.list.toggle is enter, and closes on Enter only where Enter does nothing", () => {
		closeWith("enter");
		const view = longCommandView();

		view.press(KEYS.enter);
		assert.equal(view.doneCalls(), 0);
		assert.match(view.text(), /ctrl\+o command/, "the job screen");

		const empty = harness();

		empty.press(KEYS.enter);
		assert.equal(empty.doneCalls(), 1, "an empty list has no job to open");
	});

	void it("expands a long command with Ctrl+O when jobs.list.toggle is ctrl+o, and closes the list, where Ctrl+O is no control, with it", () => {
		closeWith("ctrl+o");
		const view = longCommandView();

		view.press(KEYS.enter, KEYS.ctrlO);
		assert.equal(view.doneCalls(), 0);
		assert.doesNotMatch(view.text(), /● live/, "the command fills the screen");
		view.press(KEYS.escape, KEYS.escape);
		assert.equal(view.doneCalls(), 1, "Escape leaves the job, then closes the list");

		const list = longCommandView();

		list.press(KEYS.ctrlO);
		assert.equal(list.doneCalls(), 1);
	});

	void it("types a configured printable key into a message, and closes with it once the message sheet is gone", () => {
		closeWith("x");
		const view = longCommandView();

		view.press(KEYS.enter, "m");
		view.type("fix x");
		assert.equal(view.doneCalls(), 0);
		assert.match(view.text(), /fix x/);
		view.press(KEYS.escape, "x");
		assert.equal(view.doneCalls(), 1);
	});

	void it("still closes with the default ctrl+alt+b from the list, the job screen and an open message sheet", () => {
		for (const keys of [[], [KEYS.enter], [KEYS.enter, "m"]]) {
			const view = longCommandView();

			view.press(...keys, KEYS.ctrlAltB);
			assert.equal(view.doneCalls(), 1, keys.join(" "));
		}
	});
});
