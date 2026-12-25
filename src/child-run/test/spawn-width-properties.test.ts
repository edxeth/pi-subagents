import * as fc from "fast-check";
import {
	getSpawnWidthLimit,
	initializeSpawnWidthForSession,
	resolveSpawnWidth,
	type SpawnWidthScope,
} from "../spawn-width.ts";
import { afterEach, assert, describe, it } from "../../../test/support/index.ts";
import { resetRuntimeSlots } from "../../../test/support/runtime-slots.ts";

const widthText = fc.oneof(
	fc.integer({ min: 0, max: 400 }).map(String),
	fc.constantFrom("", " ", "-3", "1.5", "abc", "16x", " 8 ", "0040"),
	fc.string({ maxLength: 6 }),
);

const maybe = <T>(arbitrary: fc.Arbitrary<T>) => fc.option(arbitrary, { nil: undefined });

const lowering = fc.option(fc.integer({ min: 0, max: 1000 }), { nil: null });

const scope: fc.Arbitrary<SpawnWidthScope> = fc.oneof(
	fc.constant<SpawnWidthScope>({ kind: "child" }),
	fc
		.integer({ min: 1, max: 256 })
		.map((operatorCeiling) => ({ kind: "top-level", operatorCeiling }) satisfies SpawnWidthScope),
);

const childIdentity = fc
	.constantFrom(
		"PI_SUBAGENT_AGENT",
		"PI_SUBAGENT_PARENT_SESSION",
		"PI_SUBAGENT_NAME",
		"PI_SUBAGENT_SESSION",
		"PI_SUBAGENT_SURFACE",
	)
	.map((key) => ({ PI_SUBAGENT_AGENT: "", [key]: key === "PI_SUBAGENT_AGENT" ? "lead" : "x" }));

function wholeNumber(text: string | undefined) {
	return text !== undefined && /^\d+$/.test(text.trim()) ? Number(text.trim()) : undefined;
}

void describe("the spawn width rule", () => {
	afterEach(() => resetRuntimeSlots("spawnWidth"));

	void it("never lets a lowering raise the width, for any scope and lowerings", () => {
		fc.assert(
			fc.property(scope, fc.array(lowering, { maxLength: 4 }), lowering, (widthScope, lowerings, extra) => {
				const width = resolveSpawnWidth(widthScope, lowerings);
				const ceiling = widthScope.kind === "child" ? 16 : widthScope.operatorCeiling;

				assert.ok(width <= ceiling, "the scope's ceiling bounds the width");
				assert.ok(resolveSpawnWidth(widthScope, [...lowerings, extra]) <= width, "one more lowering never raises");
			}),
		);
	});

	void it("caps a child session at 16 whatever the operator and inherited widths say, also a resumed child without an agent name", () => {
		fc.assert(
			fc.property(
				childIdentity,
				maybe(widthText),
				maybe(widthText),
				maybe(widthText),
				(identity, max, width, effective) => {
					initializeSpawnWidthForSession({
						...identity,
						PI_SUBAGENT_MAX_SPAWN_WIDTH: max,
						PI_SUBAGENT_SPAWN_WIDTH: width,
						PI_SUBAGENT_SPAWN_WIDTH_EFFECTIVE: effective,
					});

					assert.ok(getSpawnWidthLimit() <= 16);
				},
			),
		);
	});

	void it("gives the top-level session min(PI_SUBAGENT_SPAWN_WIDTH, operator ceiling) or fails on a bad ceiling", () => {
		fc.assert(
			fc.property(maybe(widthText), maybe(widthText), (max, width) => {
				initializeSpawnWidthForSession({ PI_SUBAGENT_MAX_SPAWN_WIDTH: max, PI_SUBAGENT_SPAWN_WIDTH: width });
				const operatorCeiling = max === undefined ? 16 : wholeNumber(max);

				if (operatorCeiling === undefined || operatorCeiling < 1 || operatorCeiling > 256) {
					assert.throws(() => getSpawnWidthLimit(), /PI_SUBAGENT_MAX_SPAWN_WIDTH must be a whole number from 1 to 256/);

					return;
				}

				assert.equal(getSpawnWidthLimit(), Math.min(operatorCeiling, wholeNumber(width) ?? Number.POSITIVE_INFINITY));
			}),
		);
	});
});
