import { writeFileSync } from "node:fs";
import { setTimeout as delay } from "node:timers/promises";
import { join } from "node:path";
import { loadKeybindings } from "../../keybindings/extension-keybindings.ts";
import { completedSubagentResults } from "../../child-run/state.ts";
import { afterEach, assert, createTestDir, describe, it, usePrivateAgentDir } from "../../../test/support/index.ts";
import { SubagentsOverlay } from "../subagents-overlay.ts";
import { createOverlay, disposeCreatedOverlays, renderText } from "../../../test/support/overlay-harness.ts";

usePrivateAgentDir();

const RIGHT = "\u001b[C";

const DOWN = "\u001b[B";

function closeWith(key: string) {
	const dir = process.env.PI_CODING_AGENT_DIR ?? "";

	writeFileSync(join(dir, "pi-subagents.json"), JSON.stringify({ keybindings: { "agents.list.toggle": key } }));
	assert.deepEqual(loadKeybindings().issues, []);
}

function press(overlay: SubagentsOverlay, ...keys: string[]) {
	for (const key of keys) overlay.handleInput(key);
}

async function until(check: () => boolean) {
	for (let tries = 0; tries < 80 && !check(); tries++) {
		// oxlint-disable-next-line no-await-in-loop -- polling: each check follows the previous delay
		await delay(25);
	}

	assert.ok(check());
}

// WARNING: review F10: a configured agents.list.toggle key closes /subagents only when no control of the overlay and no focused text field used it.
void describe("/subagents overlay: a configured agents.list.toggle key and the overlay's own controls", () => {
	afterEach(() => {
		disposeCreatedOverlays();
		completedSubagentResults.delete("c1");
		process.env.PI_CODING_AGENT_DIR = createTestDir();
		loadKeybindings();
	});

	void it("switches tabs with Right when agents.list.toggle is right, and never closes with it, Right being the tab control on every tab", () => {
		closeWith("right");
		const h = createOverlay();
		const running = renderText(h.overlay);

		assert.ok(h.overlay instanceof SubagentsOverlay, "the overlay /subagents opens");

		press(h.overlay, RIGHT);
		assert.equal(h.closed(), false);
		assert.notEqual(renderText(h.overlay), running, "the next tab");
		press(h.overlay, RIGHT);
		assert.equal(h.closed(), false, "Agents is the next tab");
		press(h.overlay, RIGHT);
		assert.equal(h.closed(), false, "Right is the tab control even on the last tab");
	});

	void it("types a configured printable key into the resume message, and closes with it from a list where it is no control", async () => {
		closeWith("x");
		const dir = createTestDir();

		completedSubagentResults.set("c1", {
			id: "c1",
			name: "scout",
			task: "",
			summary: "",
			exitCode: 0,
			elapsed: 1000,
			agent: "worker",
			mode: "background",
			status: "completed",
			deliveryState: "detached",
			parentClosePolicy: "terminate",
			async: true,
			deliveredTo: null,
			sessionFile: join(dir, "missing.jsonl"),
		});

		const h = createOverlay();

		press(h.overlay, RIGHT);
		await until(() => /scout/.test(renderText(h.overlay)));
		press(h.overlay, DOWN);
		press(h.overlay, "m");

		press(h.overlay, ..."fix x".split(""));
		assert.equal(h.closed(), false);
		assert.match(renderText(h.overlay), /fix x/);
		press(h.overlay, "\u001b");
		press(h.overlay, "x");
		assert.equal(h.closed(), true);
	});
});
