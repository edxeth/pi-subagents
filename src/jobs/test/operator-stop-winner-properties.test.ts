import * as fc from "fast-check";
import { join } from "node:path";
import { adoptJob } from "../adopted-jobs.ts";
import { type BackgroundJob, stopAllJobs, stopJob } from "../background-jobs.ts";
import type { OperatorStop } from "../../types.ts";
import { afterEach, assert, createTestDir, describe, it } from "../../../test/support/index.ts";

type Cause = { by: "agent" } | { by: "timeout" } | { by: "operator"; stop: OperatorStop };

const operatorStop: fc.Arbitrary<OperatorStop> = fc.oneof(
	fc.record({ by: fc.constant("operator" as const), wake: fc.boolean() }),
	fc.record({ by: fc.constant("operator" as const), wake: fc.boolean(), note: fc.string({ maxLength: 8 }) }),
);

const cause: fc.Arbitrary<Cause> = fc.oneof(
	fc.constant({ by: "agent" as const }),
	fc.constant({ by: "timeout" as const }),
	operatorStop.map((stop) => ({ by: "operator" as const, stop })),
);

void describe("the stop that wins (property)", () => {
	afterEach(async () => {
		await stopAllJobs();
	});

	void it("sets the end, the operator's reason and the wake choice from the first stop only, whatever stops follow", () => {
		const dir = createTestDir();

		fc.assert(
			fc.property(fc.array(cause, { minLength: 1, maxLength: 5 }), (causes) => {
				const ends: BackgroundJob[] = [];

				const adopted = adoptJob({
					command: "sleep 30",
					cwd: dir,
					logPathFor: (id) => join(dir, `${id}.log`),
					abort: () => {},
					onEnd: (job) => ends.push({ ...job }),
				});

				for (const next of causes) {
					if (next.by === "agent") stopJob(adopted.job.id);
					else if (next.by === "timeout") adopted.stop("timed-out");
					else stopJob(adopted.job.id, next.stop);
				}

				adopted.settle({ exitCode: null });
				const [first] = causes;

				assert.equal(ends.length, 1);
				assert.equal(ends[0]?.state, first?.by === "timeout" ? "timed-out" : "stopped");
				assert.deepEqual(ends[0]?.operatorStop, first?.by === "operator" ? first.stop : undefined);
			}),
		);
	});
});
