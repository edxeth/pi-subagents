// oxlint-disable-next-line import/no-unassigned-import -- side-effect-only: the test baseline (environment reset)
import "../../../test/support/index.ts";
import assert from "node:assert/strict";
import { afterEach, beforeEach, test } from "node:test";
import { onExitSignal } from "../exit-signals.ts";

const SIGNALS = ["SIGTERM", "SIGHUP"] as const;

const installed = SIGNALS.map((signal) => ({ signal, listeners: process.listeners(signal) }));

// WARNING: the test baseline's own listeners end this process on an emitted signal.
beforeEach(() => {
	for (const { signal } of installed) process.removeAllListeners(signal);
});

afterEach(() => {
	for (const { signal, listeners } of installed) {
		process.removeAllListeners(signal);

		for (const listener of listeners) process.on(signal, listener);
	}
});

for (const mode of ["print", "json", "rpc"] as const) {
	void test(`a ${mode} session runs its exit work on ${SIGNALS.join(" and ")}, until the listeners are removed`, () => {
		let exits = 0;
		const remove = onExitSignal(mode, () => exits++);

		for (const signal of SIGNALS) process.emit(signal);
		assert.equal(exits, SIGNALS.length);
		remove();

		for (const signal of SIGNALS) process.emit(signal);
		assert.equal(exits, SIGNALS.length, "no exit work after the listeners are removed");
	});
}

void test("the exit work runs before a signal listener installed earlier, such as Pi's own", () => {
	const order: string[] = [];

	process.on("SIGTERM", () => order.push("pi"));
	onExitSignal("print", () => order.push("exit work"));
	process.emit("SIGTERM");
	assert.deepEqual(order, ["exit work", "pi"]);
});

void test("an interactive session installs no signal listener: Pi emits session_shutdown first there", () => {
	onExitSignal("tui", () => assert.fail("no exit work from a signal in interactive mode"));

	for (const signal of SIGNALS) assert.equal(process.listenerCount(signal), 0);
});
