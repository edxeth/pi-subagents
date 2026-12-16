import * as fc from "fast-check";
import { formatElapsed, formatElapsedSince, nextElapsedChangeAt } from "../elapsed-format.ts";
import { assert, describe, it } from "../../../test/support/index.ts";

void describe("elapsed formatting", () => {
	void it("formats watcher elapsed values as seconds, not milliseconds", () => {
		assert.equal(formatElapsed(7), "7s");
		assert.equal(formatElapsed(65), "1m 5s");
	});

	void it("leaves the zero seconds out of a fixed time such as a limit, and keeps them in a time that still counts", () => {
		assert.equal(formatElapsed(90 * 60), "90m");
		assert.equal(formatElapsed(0), "0s");
		assert.equal(formatElapsedSince(0, 3 * 60_000), "3m 0s");
	});

	void it("names the first moment the label text changes (the widget's one label timer), for any start and any now", () => {
		fc.assert(
			fc.property(
				fc.integer({ min: 0, max: 2_000_000_000_000 }),
				fc.integer({ min: -10_000, max: 7_200_000 }),
				fc.integer({ min: 0, max: 1500 }),
				(from, offset, probe) => {
					const now = from + offset;
					const at = nextElapsedChangeAt(from, now);
					const label = formatElapsedSince(from, now);

					assert.ok(at > now, "the change lies ahead");
					assert.ok(at - now <= 1000 || now < from, "a running label changes within a second");
					assert.equal(formatElapsedSince(from, Math.min(now + probe, Math.ceil(at) - 1)), label);
					assert.notEqual(formatElapsedSince(from, Math.ceil(at)), label);
				},
			),
		);
	});
});
