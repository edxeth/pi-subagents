import * as fc from "fast-check";
import type { RunningSubagent } from "../../../types.ts";
import { childProgressAt, creditDeclaredWait, observeProgressStamp, recordProgressAt } from "../timeout-budget.ts";
import { assert, describe, it } from "../../../../test/support/index.ts";

const START = 1_000_000;

const instant = fc.oneof(
	fc.integer({ min: 0, max: START * 4 }),
	fc.constantFrom(0, START - 1, START, START + 1, Number.MAX_SAFE_INTEGER),
);

const observation = fc.oneof(
	fc.record({
		kind: fc.constant("stamp" as const),
		stamp: fc.oneof(
			instant.map((at) => `42:${at}:${at}`),
			fc.nat().map((count) => `42:${count}`),
			fc.string(),
		),
	}),
	fc.record({
		kind: fc.constant("entries" as const),
		times: fc.array(
			fc.oneof(
				instant.map((at) => new Date(Math.min(at, 8.64e15)).toISOString()),
				fc.string(),
			),
			{
				maxLength: 3,
			},
		),
	}),
	fc.record({
		kind: fc.constant("wait" as const),
		deadlineAt: instant,
		ownRun: fc.boolean(),
		endedAt: fc.option(instant, { nil: undefined }),
	}),
);

type Observation = typeof observation extends fc.Arbitrary<infer T> ? T : never;

function apply(running: RunningSubagent, step: Observation, now: number) {
	if (step.kind === "stamp") observeProgressStamp(running, step.stamp, now);

	if (step.kind === "entries") {
		const entries = step.times.map((timestamp) => ({ type: "message", timestamp, message: { role: "assistant" } }));
		const at = childProgressAt(entries, now);

		if (at !== undefined) recordProgressAt(running, at);
	}

	if (step.kind === "wait") {
		const wait = { questionId: "q", deadlineAt: step.deadlineAt, runStartedAt: step.ownRun ? START : START + 7 };
		creditDeclaredWait(running, wait, step.endedAt === undefined ? now : Math.min(now, step.endedAt));
	}
}

void describe("idle clock progress", () => {
	void it("never moves backwards, never before the run's start, and never past the latest look", () => {
		fc.assert(
			fc.property(fc.array(fc.tuple(fc.nat({ max: START }), observation), { maxLength: 12 }), (steps) => {
				const running: RunningSubagent = {
					id: "c",
					name: "c",
					task: "t",
					mode: "interactive",
					executionState: "running",
					deliveryState: "detached",
					parentClosePolicy: "terminate",
					startTime: START,
					sessionFile: "/nonexistent/c.jsonl",
				};

				let now = START;
				let previous = START;

				for (const [advance, step] of steps) {
					now += advance;
					apply(running, step, now);
					const progress = running.lastProgressAt ?? START;

					assert.ok(progress >= previous, `progress went back from ${previous} to ${progress}`);
					assert.ok(progress >= START && progress <= now, `progress ${progress} outside [${START}, ${now}]`);
					previous = progress;
				}
			}),
		);
	});
});
