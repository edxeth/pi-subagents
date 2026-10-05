import { formatElapsed } from "../../src/runtime/elapsed-format.ts";
import { assert, describe, it } from "../support/index.ts";

void describe("elapsed formatting", () => {
	void it("formats watcher elapsed values as seconds, not milliseconds", () => {
		assert.equal(formatElapsed(7), "7s");
		assert.equal(formatElapsed(65), "1m 5s");
	});
});
