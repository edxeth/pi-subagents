import { watchParentPresence } from "../../src/runtime/parent-presence-watch.ts";
import { assert, describe, it } from "../support/index.ts";

/**
 * The parent presence watch of a wait for the answer
 * (`src/runtime/parent-presence-watch.ts`): it reports the parent gone after
 * two readings in a row, a present reading resets the count, `stop()` ends it,
 * and a check that throws is logged and does not end the session.
 */

/** The watch's poll interval, from its module. */
const POLL_MS = 2000;

void describe("the parent presence watch during a wait for the answer", () => {
	void it("reports the parent gone after two readings in a row; a present reading in between starts over", (t) => {
		t.mock.timers.enable({ apis: ["setInterval"] });
		const readings = [false, true, false, true, true, true];
		let reported = 0;

		const watch = watchParentPresence(
			() => readings.shift() ?? true,
			() => (reported += 1),
		);

		t.mock.timers.tick(POLL_MS - 1);
		assert.equal(readings.length, 6, "no reading before the first interval");
		t.mock.timers.tick(1);
		t.mock.timers.tick(POLL_MS);
		t.mock.timers.tick(POLL_MS);
		t.mock.timers.tick(POLL_MS);
		assert.equal(reported, 0, "present, gone, present, gone: one gone reading in a row is not enough");
		t.mock.timers.tick(POLL_MS);
		assert.equal(reported, 1, "the second gone reading in a row reports");
		t.mock.timers.tick(POLL_MS * 3);
		assert.equal(reported, 1, "the watch stopped itself");
		assert.deepEqual(readings, [true], "and reads no more");
		watch.stop();
	});

	void it("stop() ends the watch before it reports", (t) => {
		t.mock.timers.enable({ apis: ["setInterval"] });
		let reported = 0;

		const watch = watchParentPresence(
			() => true,
			() => (reported += 1),
		);

		t.mock.timers.tick(POLL_MS);
		watch.stop();
		t.mock.timers.tick(POLL_MS * 3);
		assert.equal(reported, 0);
	});

	void it("a check that throws is logged, and the watch goes on", (t) => {
		t.mock.timers.enable({ apis: ["setInterval"] });
		const error = t.mock.method(console, "error", () => {});
		let checks = 0;
		let reported = 0;

		const watch = watchParentPresence(
			() => {
				checks += 1;

				if (checks === 1) throw new Error("Checking the parent process 42 failed: EIO");

				return true;
			},
			() => (reported += 1),
		);

		t.mock.timers.tick(POLL_MS);
		assert.equal(error.mock.callCount(), 1);
		assert.match(
			String(error.mock.calls[0].arguments[0]),
			/checking the parent's presence during the wait failed: Error: Checking the parent process 42 failed: EIO/,
		);
		assert.equal(reported, 0);
		t.mock.timers.tick(POLL_MS * 2);
		assert.equal(reported, 1, "two readings after the failed one report");
		watch.stop();
	});
});
