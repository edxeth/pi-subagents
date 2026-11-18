// oxlint-disable-next-line import/no-unassigned-import -- side-effect-only: the test baseline (environment reset)
import "../../../test/support/index.ts";
import assert from "node:assert/strict";
import { mock, test } from "node:test";
import * as fc from "fast-check";
import { createRenewingWorkReporter } from "../renewing-work-reporter.ts";

const HEARTBEAT_MS = 10_000;

const STEP_MS = 250;

type Counts = [count: number, background: number, jobs: number];

type Step = { kind: "publish"; counts: Counts } | { kind: "advance"; ms: number };

const amount = fc.oneof(fc.constant(0), fc.integer({ min: 1, max: 4 }));

const step: fc.Arbitrary<Step> = fc.oneof(
	fc.record({ kind: fc.constant("publish" as const), counts: fc.tuple(amount, amount, amount) }),
	fc.record({
		kind: fc.constant("advance" as const),
		ms: fc.oneof(
			fc.constantFrom(HEARTBEAT_MS - STEP_MS, HEARTBEAT_MS, HEARTBEAT_MS + STEP_MS),
			fc.integer({ min: 0, max: 100 }).map((steps) => steps * STEP_MS),
		),
	}),
);

const outstanding = ([count, , jobs]: Counts) => count > 0 || jobs > 0;

const settle = () =>
	new Promise<void>((resolve) => setImmediate(() => setImmediate(() => setImmediate(() => resolve()))));

async function run(
	steps: Step[],
	check: (event: Observation) => void,
	finish?: (writes: Write[], clears: number) => Promise<void> | void,
) {
	mock.timers.enable({ apis: ["setTimeout"] });
	let now = 0;
	const writes: Write[] = [];
	let clears = 0;

	const reporter = createRenewingWorkReporter(
		async (count, background, jobs) => {
			writes.push({ at: now, counts: [count, background, jobs] });
		},
		async () => {
			clears++;
		},
	);

	try {
		let current: Counts | undefined;

		for (const item of steps) {
			const before = writes.length;

			if (item.kind === "publish") {
				// oxlint-disable-next-line no-await-in-loop -- each step acts on the state the steps before it left.
				await reporter.publish(...item.counts);
				current = item.counts;
			} else {
				for (let left = item.ms; left > 0; left -= STEP_MS) {
					now += STEP_MS;
					mock.timers.tick(STEP_MS);
					// oxlint-disable-next-line no-await-in-loop -- the next clock step must see this step's write.
					await settle();
				}
			}

			check({ step: item, current, now, added: writes.slice(before), writes });
		}

		await reporter.stop();
		mock.timers.tick(6 * HEARTBEAT_MS);
		await settle();
		await finish?.(writes, clears);
	} finally {
		mock.timers.reset();
	}
}

type Write = { at: number; counts: Counts };

type Observation = { step: Step; current: Counts | undefined; now: number; added: Write[]; writes: Write[] };

void test("after every publish the transport's latest write carries exactly the published counts, written at most once", async () => {
	await fc.assert(
		fc.asyncProperty(fc.array(step, { maxLength: 30 }), async (steps) => {
			await run(steps, ({ step: item, added, writes }) => {
				if (item.kind !== "publish") return;
				assert.ok(added.length <= 1, "one publish writes at most once");
				assert.deepEqual(writes.at(-1)?.counts, item.counts);
			});
		}),
	);
});

void test("a publish of the counts already written adds no write", async () => {
	await fc.assert(
		fc.asyncProperty(fc.array(step, { maxLength: 30 }), async (steps) => {
			let lastWritten: Counts | undefined;

			await run(steps, ({ step: item, added, writes }) => {
				if (item.kind === "publish" && lastWritten && lastWritten.join() === item.counts.join()) {
					assert.equal(added.length, 0);
				}

				lastWritten = writes.at(-1)?.counts;
			});
		}),
	);
});

void test("time alone writes only while children or jobs run, and every such write repeats the latest counts", async () => {
	await fc.assert(
		fc.asyncProperty(fc.array(step, { maxLength: 30 }), async (steps) => {
			await run(steps, ({ step: item, current, added }) => {
				if (item.kind !== "advance") return;

				if (!current || !outstanding(current)) {
					assert.equal(added.length, 0, "nothing outstanding: no renewal");

					return;
				}

				for (const write of added) assert.deepEqual(write.counts, current);
			});
		}),
	);
});

void test("while children or jobs run, no more than one heartbeat interval passes without a write", async () => {
	await fc.assert(
		fc.asyncProperty(fc.array(step, { maxLength: 30 }), async (steps) => {
			await run(steps, ({ current, now, writes }) => {
				if (!current || !outstanding(current)) return;
				const last = writes.at(-1);

				assert.ok(last, "outstanding work has been written");
				assert.ok(now - last.at <= HEARTBEAT_MS, `last write at ${last.at}, now ${now}`);
			});
		}),
	);
});

void test("stop clears exactly once and nothing is written after it, whatever came before", async () => {
	await fc.assert(
		fc.asyncProperty(fc.array(step, { maxLength: 30 }), async (steps) => {
			let writesAtStop = -1;

			await run(
				steps,
				({ writes }) => {
					writesAtStop = writes.length;
				},
				(writes, clears) => {
					assert.equal(clears, 1);
					assert.equal(writes.length, Math.max(writesAtStop, 0), "no write after stop");
				},
			);
		}),
	);
});
