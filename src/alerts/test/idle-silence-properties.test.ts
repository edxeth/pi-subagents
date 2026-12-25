import * as fc from "fast-check";
import {
	advanceSilence,
	formatAlertSilence,
	type IdleAlertChain,
	parseIdleAlertSetting,
	type SilenceClock,
	takeIdleAlertStep,
} from "../idle-alerts.ts";
import { IDLE_ALERTS_PER_TASK, remainingIdleAlerts, startObservationTask } from "../../observe/observation-ledger.ts";
import { assert, describe, it } from "../../../test/support/index.ts";

const MAX_SILENCE_STEP_MS = 4000;

const IDLE_ALERTS_PER_CALL = 3;

function latestStepReached(silenceMs: number, firstMs: number, sent: number) {
	let due: number | undefined;

	for (let step = sent; step < IDLE_ALERTS_PER_CALL; step++) if (silenceMs >= firstMs * 3 ** step) due = step;

	return due;
}

type Poll = { gapMs: number; progress: "same" | "new" | "unwatched" };

function shownSeconds(text: string) {
	const match = /^(?:(\d+)m)?(?: ?(\d+)s)?$/.exec(text);

	if (!match || text === "") throw new Error(`not an elapsed time: ${JSON.stringify(text)}`);

	return Number(match[1] ?? 0) * 60 + Number(match[2] ?? 0);
}

const poll = fc.record(
	{
		gapMs: fc.oneof(
			fc.integer({ min: 0, max: 5000 }),
			fc.integer({ min: -86_400_000, max: 86_400_000 }),
			fc.constantFrom(0, 1, 1999, 2000, 2001, 3999, 4000, 4001, -1, 8 * 3_600_000),
		),
		progress: fc.constantFrom("same", "same", "same", "new", "unwatched"),
	},
	{ noNullPrototype: true },
);

void describe("the silence clock of an idle alert (plan 3.2)", () => {
	void it("adds at most 4 s per poll, never shrinks without progress, and restarts on progress, for any polls, gaps and clock steps", () => {
		fc.assert(
			fc.property(
				fc.integer({ min: 0, max: 2_000_000_000_000 }),
				fc.array(poll, { maxLength: 60 }),
				(start, polls: Poll[]) => {
					let now = start;
					let mark = 0;
					let clock: SilenceClock | undefined;
					let pollsSinceProgress = 0;

					for (const step of polls) {
						now += step.gapMs;

						if (step.progress === "new") mark += 1;
						const progress = step.progress === "unwatched" ? undefined : `mark-${mark}`;
						const before = clock;
						clock = advanceSilence(clock, progress, now);

						if (progress === undefined) {
							assert.equal(clock, undefined, "no watched call: no silence");
							pollsSinceProgress = 0;
							continue;
						}

						assert.ok(clock);

						if (before?.progress !== progress) {
							assert.equal(clock.silenceMs, 0, "progress restarts the count");
							pollsSinceProgress = 0;
							continue;
						}

						pollsSinceProgress += 1;
						assert.ok(clock.silenceMs >= before.silenceMs, "silence never shrinks without progress");
						assert.ok(clock.silenceMs - before.silenceMs <= MAX_SILENCE_STEP_MS, "one poll adds at most 4 s");
						assert.ok(
							clock.silenceMs <= pollsSinceProgress * MAX_SILENCE_STEP_MS,
							"a sleep or a clock step adds at most 4 s",
						);
					}
				},
			),
		);
	});

	void it("reads PI_SUBAGENT_IDLE_ALERT as whole seconds in any digit spelling, any zero as off, anything else as invalid (review F3, F6)", () => {
		fc.assert(
			fc.property(
				fc.nat({ max: 1_000_000 }),
				fc.nat({ max: 3 }),
				fc.constantFrom("", " ", "\t"),
				(seconds, zeros, pad) => {
					const raw = `${pad}${"0".repeat(zeros)}${seconds}${pad}`;

					assert.deepEqual(parseIdleAlertSetting(raw), seconds === 0 ? { kind: "off" } : { kind: "seconds", seconds });
				},
			),
		);
		fc.assert(
			fc.property(fc.string(), (raw) => {
				const trimmed = raw.trim();
				const setting = parseIdleAlertSetting(raw);

				if (trimmed === "") assert.deepEqual(setting, { kind: "seconds", seconds: 600 });
				else if (trimmed === "off") assert.deepEqual(setting, { kind: "off" });
				else if (!/^\d+$/.test(trimmed)) assert.deepEqual(setting, { kind: "invalid", raw: trimmed });
			}),
		);
	});

	void it("sends at most 3 alerts per call, each only once the silence reached its step, and announces the next step truly, for any silence and limit", () => {
		fc.assert(
			fc.property(
				fc.integer({ min: 1000, max: 4 * 3_600_000 }),
				fc.array(fc.integer({ min: 0, max: 30 * 3_600_000 }), { maxLength: 40 }),
				(firstMs, silences) => {
					startObservationTask(undefined);
					const chain: IdleAlertChain = { sent: 0 };
					let announced: number | undefined = firstMs;

					for (const silenceMs of silences.toSorted((a, b) => a - b)) {
						const { sent } = chain;
						const taken = takeIdleAlertStep(chain, silenceMs, firstMs);

						if (taken === undefined) {
							assert.ok(announced === undefined || silenceMs < announced, "a due alert is never missed");
							continue;
						}

						const step = chain.sent - 1;
						assert.ok(step >= sent, "steps never repeat");
						assert.ok(silenceMs >= firstMs * 3 ** step, "an alert waits for its step");
						assert.ok(announced !== undefined && silenceMs >= announced, "no alert before the announced time");
						assert.ok(
							step + 1 === IDLE_ALERTS_PER_CALL || silenceMs < firstMs * 3 ** (step + 1),
							"one alert for the latest step reached, not a burst",
						);
						announced = taken.next.kind === "after" ? taken.next.thresholdMs : undefined;
						assert.equal(
							announced,
							step + 1 < IDLE_ALERTS_PER_CALL ? firstMs * 3 ** (step + 1) : undefined,
							"the next step is announced while one is left",
						);
					}

					assert.ok(chain.sent <= IDLE_ALERTS_PER_CALL);
				},
			),
		);
	});

	void it("counts the real time between regular polls in full", () => {
		fc.assert(
			fc.property(
				fc.integer({ min: 1, max: 100 }),
				fc.integer({ min: 0, max: MAX_SILENCE_STEP_MS }),
				(polls, gapMs) => {
					let clock = advanceSilence(undefined, "p", 0);

					for (let index = 1; index <= polls; index++) clock = advanceSilence(clock, "p", index * gapMs);
					assert.equal(clock?.silenceMs, polls * gapMs);
				},
			),
		);
	});

	void it("shows an alert's silence in whole minutes, never below the step it crossed, above the count, or a minute short", () => {
		fc.assert(
			fc.property(
				fc.integer({ min: 1, max: 4 * 3600 }),
				fc.integer({ min: 0, max: IDLE_ALERTS_PER_CALL - 1 }),
				fc.oneof(fc.integer({ min: 0, max: 4000 }), fc.integer({ min: 0, max: 8 * 3_600_000 })),
				(limitSeconds, step, overMs) => {
					const firstMs = limitSeconds * 1000;
					const silenceMs = firstMs * 3 ** step + overMs;
					const steps = Array.from({ length: IDLE_ALERTS_PER_CALL }, (_, each) => firstMs * 3 ** each);
					const crossedSeconds = Math.max(...steps.filter((each) => each <= silenceMs)) / 1000;
					const shown = shownSeconds(formatAlertSilence(silenceMs, firstMs));

					assert.ok(shown >= crossedSeconds, "never below the step it crossed");
					assert.ok(shown * 1000 <= silenceMs, "never more than the counted silence");
					assert.ok(silenceMs - shown * 1000 < 60_000, "at most a minute short");
					assert.ok(shown === crossedSeconds || shown % 60 === 0, "whole minutes unless it is the crossed step");
				},
			),
		);
	});

	void it("shares 4 idle alerts per task among silent calls and parked children: at most 3 each, each at its step, and a first alert never refused while one is left", () => {
		const event = fc.record(
			{ subject: fc.nat({ max: 4 }), silenceMs: fc.integer({ min: 0, max: 30 * 3_600_000 }) },
			{ noNullPrototype: true },
		);

		fc.assert(
			fc.property(
				fc.array(fc.integer({ min: 1000, max: 4 * 3_600_000 }), { minLength: 5, maxLength: 5 }),
				fc.array(event, { maxLength: 80 }),
				(firstMs, events) => {
					startObservationTask(undefined);
					const chains: IdleAlertChain[] = firstMs.map(() => ({ sent: 0 }));
					let remaining = IDLE_ALERTS_PER_TASK;

					for (const { subject, silenceMs } of events) {
						const chain = chains[subject];
						const { sent } = chain;
						const due = latestStepReached(silenceMs, firstMs[subject], sent);
						const taken = takeIdleAlertStep(chain, silenceMs, firstMs[subject]);
						const step = taken && chain.sent - 1;

						if (sent === 0 && due !== undefined && remaining > 0)
							assert.equal(step, due, "a subject's first alert goes out while the task has one left");

						if (step === undefined) {
							assert.equal(chain.sent, sent, "no alert, no step used");
							continue;
						}

						assert.equal(step, due, "the budget only holds back, it never moves a step");
						assert.ok(silenceMs >= firstMs[subject] * 3 ** step, "an alert waits for its step");
						assert.ok(remaining > 0, "never past the task's budget");
						assert.ok(sent === 0 || remaining > 1, "a follow-up never takes the task's last alert");
						remaining -= 1;
						assert.equal(remainingIdleAlerts(), remaining, "each alert is charged to the task once");
					}

					assert.ok(chains.every((each) => each.sent <= IDLE_ALERTS_PER_CALL));
				},
			),
		);
	});

	void it("shows a 90 s limit's first follow-up a second late as its own step, 4m30s, not 4m", () => {
		assert.equal(formatAlertSilence(271_000, 90_000), formatAlertSilence(270_000, 270_000));
		assert.equal(shownSeconds(formatAlertSilence(271_000, 90_000)), 270);
	});
});
