import type { CustomEntry, SessionInfoEntry } from "@earendil-works/pi-coding-agent";
import * as fc from "fast-check";
import { readSwarmOnBranch } from "../swarm-state.ts";
import { assert, describe, it } from "../../../test/support/index.ts";

const THIS_SESSION = "session-this";

const STATE_TYPE = "pi-subagents:swarm";

type Step =
	| { kind: "on"; boardFile: string }
	| { kind: "off" }
	| { kind: "foreign-on"; boardFile: string; sessionId: string }
	| { kind: "malformed"; customType: string; data: fc.JsonValue }
	| { kind: "other-entry" };

const boardFile = fc.stringMatching(/^\/[a-z]{1,8}\/board\.md$/);

const malformedData = fc.oneof(
	boardFile.map((file) => ({
		version: 2,
		active: true,
		sessionId: THIS_SESSION,
		boardFile: file,
		resultsFolder: "/r",
	})),
	boardFile.map((file) => ({ version: 1, active: true, sessionId: THIS_SESSION, boardFile: file })),
	boardFile.map((file) => ({ version: 1, active: true, boardFile: file, resultsFolder: "/r" })),
	boardFile.map((file) => ({
		version: 1,
		active: "yes",
		sessionId: THIS_SESSION,
		boardFile: file,
		resultsFolder: "/r",
	})),
	fc.constantFrom<fc.JsonValue>(null, "on", 1, [], { active: false }, { version: 2, active: false }),
	fc.jsonValue(),
);

const step: fc.Arbitrary<Step> = fc.oneof(
	boardFile.map((file) => ({ kind: "on", boardFile: file }) satisfies Step),
	fc.constant<Step>({ kind: "off" }),
	fc
		.tuple(
			boardFile,
			fc.string({ maxLength: 12 }).filter((id) => id !== THIS_SESSION),
		)
		.map(([file, sessionId]) => ({ kind: "foreign-on", boardFile: file, sessionId }) satisfies Step),
	fc
		.tuple(fc.constantFrom(STATE_TYPE, "pi-subagents:other"), malformedData)
		.map(([customType, data]) => ({ kind: "malformed", customType, data }) satisfies Step),
	boardFile.map(
		(file) =>
			({
				kind: "malformed",
				customType: "pi-subagents:other",
				data: { version: 1, active: true, sessionId: THIS_SESSION, boardFile: file, resultsFolder: "/r" },
			}) satisfies Step,
	),
	fc.constant<Step>({ kind: "other-entry" }),
);

function entryOf(item: Step, index: number) {
	const base = {
		id: `e${index}`,
		parentId: index === 0 ? null : `e${index - 1}`,
		timestamp: "2026-01-01T00:00:00.000Z",
	};

	if (item.kind === "other-entry") return { ...base, type: "session_info", name: "x" } satisfies SessionInfoEntry;

	const custom = (customType: string, data: fc.JsonValue) =>
		({ ...base, type: "custom", customType, data }) satisfies CustomEntry;

	if (item.kind === "on") {
		return custom(STATE_TYPE, {
			version: 1,
			active: true,
			sessionId: THIS_SESSION,
			boardFile: item.boardFile,
			resultsFolder: `${item.boardFile}.results`,
		});
	}

	if (item.kind === "foreign-on") {
		return custom(STATE_TYPE, {
			version: 1,
			active: true,
			sessionId: item.sessionId,
			boardFile: item.boardFile,
			resultsFolder: `${item.boardFile}.results`,
		});
	}

	if (item.kind === "off") return custom(STATE_TYPE, { version: 1, active: false });

	return custom(item.customType, item.data);
}

void describe("the swarm state of a branch", () => {
	void it("is the last valid on or off entry of this session; foreign and malformed entries change nothing", () => {
		fc.assert(
			fc.property(fc.array(step, { maxLength: 12 }), (steps) => {
				let expected: { boardFile: string; resultsFolder: string } | undefined;

				for (const item of steps) {
					if (item.kind === "on") expected = { boardFile: item.boardFile, resultsFolder: `${item.boardFile}.results` };

					if (item.kind === "off") expected = undefined;
				}

				assert.deepEqual(readSwarmOnBranch(steps.map(entryOf), THIS_SESSION), expected);
			}),
		);
	});
});
