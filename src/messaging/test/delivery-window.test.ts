import { drainUnderWindow } from "../delivery-window.ts";
import { assert, describe, it } from "../../../test/support/index.ts";

const WINDOW_BYTES = 8 * 1024;

const LETTER_BYTES = 100;

function drain(pending: readonly string[], spent: number, priority: ReadonlySet<string>) {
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
