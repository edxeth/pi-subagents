import * as fc from "fast-check";
import { advanceSilence, MAX_SILENCE_STEP_MS, parseIdleAlertSetting, type SilenceClock } from "../idle-alerts.ts";
import { assert, describe, it } from "../../../test/support/index.ts";

type Poll = { gapMs: number; progress: "same" | "new" | "unwatched" };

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
});
