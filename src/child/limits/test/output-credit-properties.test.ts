import * as fc from "fast-check";
import { assert, describe, it } from "../../../../test/support/index.ts";
import { resetRuntimeSlots } from "../../../../test/support/runtime-slots.ts";
import { childLimitsState, type TrackedCall } from "../limits-state.ts";
import { creditOutput } from "../run-activity.ts";

const LIMIT_MS = 1000;

void describe("the output credit of a running call (ADR 0012)", () => {
	void it("moves the idle clock by three limits in all at most, and never past the output itself", () => {
		fc.assert(
			fc.property(fc.array(fc.integer({ min: 0, max: LIMIT_MS * 2 }), { maxLength: 40 }), (gaps) => {
				resetRuntimeSlots("childLimits");
				const state = childLimitsState(0);
				const call: TrackedCall = { name: "bash", args: "{}", startedAt: 0, parentId: undefined, outputCreditMs: 0 };
				let now = 0;

				for (const gap of gaps) {
					now += gap;
					creditOutput(state, call, now, LIMIT_MS);
					assert.equal(state.clockFrom, Math.min(now, 3 * LIMIT_MS));
				}
			}),
		);
		resetRuntimeSlots("childLimits");
	});
});
