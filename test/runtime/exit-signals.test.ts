// oxlint-disable-next-line import/no-unassigned-import -- side-effect-only: the test baseline (environment reset)
import "../support/index.ts";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { test } from "node:test";
import { onExitSignal } from "../../src/runtime/exit-signals.ts";

const SIGNALS: NodeJS.Signals[] = process.platform === "win32" ? ["SIGTERM"] : ["SIGTERM", "SIGHUP"];

for (const mode of ["print", "json", "rpc"] as const) {
	void test(`a ${mode} session runs its exit work on ${SIGNALS.join(" and ")}, until the listeners are removed`, () => {
		const source = new EventEmitter();
		let exits = 0;
		const remove = onExitSignal(mode, () => exits++, source);

		for (const signal of SIGNALS) source.emit(signal);
		assert.equal(exits, SIGNALS.length);
		remove();

		for (const signal of SIGNALS) source.emit(signal);
		assert.equal(exits, SIGNALS.length, "no exit work after the listeners are removed");
	});
}

void test("the exit work runs before a signal listener installed earlier, such as Pi's own", () => {
	const source = new EventEmitter();
	const order: string[] = [];

	source.on("SIGTERM", () => order.push("pi"));
	onExitSignal("print", () => order.push("exit work"), source);
	source.emit("SIGTERM");
	assert.deepEqual(order, ["exit work", "pi"]);
});

void test("an interactive session installs no signal listener: Pi emits session_shutdown first there", () => {
	const source = new EventEmitter();

	onExitSignal("tui", () => assert.fail("no exit work from a signal in interactive mode"), source);

	for (const signal of SIGNALS) assert.equal(source.listenerCount(signal), 0);
});
