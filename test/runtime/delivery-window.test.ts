import { drainUnderWindow } from "../../src/runtime/delivery-window.ts";
import { assert, describe, it } from "../support/index.ts";

/**
 * The order the delivery window keeps across senders (ADR 0006, "Flow control";
 * README "Limits"): pending letters go in arrival order whatever their sender;
 * past a full window only a priority letter passes, pulled with its own
 * sender's earlier letters, and every other sender's letters wait in their
 * order. Names here are `<sender>-<n>`, in arrival order, as the inbox lists them.
 */

/** The window's allowance (`DELIVERY_BYTES` in delivery-window.ts): 8 KiB of rendered letters. */
const WINDOW_BYTES = 8 * 1024;

/** A small rendered letter. */
const LETTER_BYTES = 100;

/** The letters one drain takes, in order, when `spent` bytes already fill the window. */
function drain(pending: readonly string[], spent: number, priority: ReadonlySet<string>): string[] {
	const taken: string[] = [];

	drainUnderWindow(
		pending,
		spent,
		(name) => ({ sender: name.split("-")[0] ?? "", priority: priority.has(name) }),
		(name) => {
			taken.push(name);

			return LETTER_BYTES;
		},
	);

	return taken;
}

void describe("the delivery window across senders", () => {
	void it("takes the interleaved letters of several senders in arrival order while it has room", () => {
		assert.deepEqual(drain(["a-1", "b-1", "a-2", "c-1", "b-2"], 0, new Set()), ["a-1", "b-1", "a-2", "c-1", "b-2"]);
	});

	void it("passes a priority letter through a full window with only its own sender's earlier letters, in order", () => {
		assert.deepEqual(drain(["a-1", "b-1", "a-2", "b-2", "b-3", "a-3"], WINDOW_BYTES, new Set(["b-3"])), [
			"b-1",
			"b-2",
			"b-3",
		]);
	});

	void it("lets the first letter of a window pass, then holds the other senders' letters behind a priority letter", () => {
		assert.deepEqual(drain(["a-1", "b-1", "a-2", "b-2"], WINDOW_BYTES - 1, new Set(["b-2"])), ["a-1", "b-1", "b-2"]);
	});
});
