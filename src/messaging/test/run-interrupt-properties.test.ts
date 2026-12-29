import * as fc from "fast-check";
import { holdTestInterrupt } from "../../../test/support/pending-interrupt.ts";
import { assert, describe, it } from "../../../test/support/index.ts";
import { interruptPending, settledByInterrupt } from "../run-interrupt.ts";
import { resetRuntimeSlots } from "../../../test/support/runtime-slots.ts";

type Step =
	| { kind: "hold"; letterId: string }
	| { kind: "settle"; aborted: boolean; handlers: number }
	| { kind: "ask-again"; event: number };

function settledLetter(event: { aborted: boolean }) {
	const interrupt = settledByInterrupt(event);

	return interrupt?.by === "parent" ? interrupt.letterId : undefined;
}

const step = fc.oneof(
	fc.record({
		kind: fc.constant("hold" as const),
		letterId: fc.constantFrom("m-00000001", "m-00000002", "m-00000003"),
	}),
	fc.record({ kind: fc.constant("settle" as const), aborted: fc.boolean(), handlers: fc.integer({ min: 1, max: 4 }) }),
	fc.record({ kind: fc.constant("ask-again" as const), event: fc.nat() }),
);

void describe("the interrupt-pending fact (plan section 4)", () => {
	void it("is consumed once, by the first aborted settle after it is held, and every handler of one settle gets the same answer", () => {
		fc.assert(
			fc.property(fc.array(step, { maxLength: 40 }), (steps: Step[]) => {
				resetRuntimeSlots("runInterrupt");
				let pending: string | undefined;
				const settles: Array<{ event: { aborted: boolean }; answer: string | undefined }> = [];

				for (const next of steps) {
					if (next.kind === "hold") {
						holdTestInterrupt(next.letterId);
						pending = next.letterId;
					} else if (next.kind === "settle") {
						const event = { aborted: next.aborted };
						const answer = next.aborted ? pending : undefined;

						if (next.aborted) pending = undefined;
						settles.push({ event, answer });

						for (let handler = 0; handler < next.handlers; handler += 1) {
							assert.equal(settledLetter(event), answer);
						}
					} else if (settles.length > 0) {
						const earlier = settles[next.event % settles.length];
						assert.equal(settledLetter(earlier.event), earlier.answer);
					}

					assert.equal(interruptPending(), pending !== undefined);
				}
			}),
		);
	});
});
