import { writeFileSync } from "node:fs";
import * as fc from "fast-check";
import { type ChildJob, readChildStateSidecar, writeChildStateSidecar } from "../child-state-sidecar.ts";
import { isJsonObject, type JsonValue, readJsonNumber, readJsonString } from "../../session/session-json.ts";
import { assert, createTestDir, describe, it, join } from "../../../test/support/index.ts";
import { childStateFixture } from "../../../test/support/observation-sessions.ts";

const STATES = ["running", "exited", "stopped", "timed-out", "failed"] as const;

const jobId = fc.stringMatching(/^j-[0-9a-f]{1,16}$/);

const validJob = fc.record(
	{
		id: jobId,
		command: fc.string(),
		state: fc.constantFrom(...STATES),
		startedAt: fc.integer(),
		logPath: fc.string(),
		endedAt: fc.integer(),
		exitCode: fc.oneof(fc.integer(), fc.constant(null)),
		signal: fc.string(),
		error: fc.string(),
		output: fc.string(),
		outputAt: fc.integer(),
		logCuts: fc.integer(),
	},
	{ requiredKeys: ["id", "command", "state", "startedAt", "logPath"], noNullPrototype: true },
) satisfies fc.Arbitrary<ChildJob>;

function hasRequiredFields(value: JsonValue) {
	if (!isJsonObject(value)) return false;
	const id = readJsonString(value.id);

	return (
		id !== undefined &&
		/^j-[0-9a-f]{1,16}$/.test(id) &&
		readJsonString(value.command) !== undefined &&
		STATES.some((state) => state === value.state) &&
		readJsonNumber(value.startedAt) !== undefined &&
		readJsonString(value.logPath) !== undefined
	);
}

void describe("decoding the jobs field of the state file (jobs in subagent_status)", () => {
	void it("round-trips well-formed jobs through the state file", () => {
		const file = join(createTestDir(), "child.jsonl");

		fc.assert(
			fc.property(fc.array(validJob, { minLength: 1, maxLength: 6 }), (jobs) => {
				writeChildStateSidecar(file, childStateFixture({ jobs }));
				const read = readChildStateSidecar(file);

				assert.equal(read.kind, "ok");
				assert.deepEqual(read.kind === "ok" ? read.state.jobs : undefined, jobs);
			}),
		);
	});

	void it("drops each malformed job on its own, keeps the well-formed ones in order, and still reads the state file", () => {
		const file = join(createTestDir(), "child.jsonl");

		const element = fc.oneof(
			validJob,
			fc.jsonValue(),
			validJob.map((job) => Object.assign(job, { id: "../etc" })),
		);

		fc.assert(
			fc.property(fc.oneof(fc.array(element, { maxLength: 6 }), fc.jsonValue()), (value) => {
				writeFileSync(`${file}.state`, JSON.stringify({ version: 1, ...childStateFixture(), jobs: value }));
				const read = readChildStateSidecar(file);

				assert.equal(read.kind, "ok", "a malformed jobs field never makes the state file unreadable");

				if (read.kind !== "ok") return;
				const kept = Array.isArray(value) ? JSON.parse(JSON.stringify(value)).filter(hasRequiredFields) : [];

				assert.deepEqual(
					(read.state.jobs ?? []).map((job) => job.id),
					kept.map((job: { id: string }) => job.id),
				);
			}),
		);
	});
});
