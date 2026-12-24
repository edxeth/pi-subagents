import type { ChildJob } from "../../child-state/child-state-sidecar.ts";
import { formatSummary, rosterDisplayRow, summaryDisplay } from "../child-observation.ts";
import type { ObservedChild } from "../child-state-health.ts";
import { assert, describe, it } from "../../../test/support/index.ts";
import { childStateFixture, OBSERVATION_T0 } from "../../../test/support/observation-sessions.ts";

const job: ChildJob = {
	id: "j-3f2a",
	command: "npm run build",
	state: "running",
	startedAt: 0,
	logPath: "/x/j-3f2a.log",
};

const child: ObservedChild = {
	id: "abc",
	name: "builder",
	agent: "worker",
	mode: "background",
	startTime: 0,
	sessionFile: "/tmp/builder.jsonl",
	place: { path: "parent/builder", alertsGoTo: "parent", exited: true },
};

const read = {
	kind: "ok",
	raw: "",
	state: childStateFixture({ state: "exited", jobs: [job], since: 0, updatedAt: 10_000 }),
} as const;

const clock = { now: OBSERVATION_T0, isProcessAlive: () => false };

void describe("jobs of an exited child are last known, not running (job review F7)", () => {
	void it("labels the job section of the agent's summary as last known", () => {
		const text = formatSummary(child, read, clock);

		assert.match(text, /background jobs \(last known\):/);
		assert.doesNotMatch(text, /background jobs \(1 running/);
	});

	void it("shows the job rows and the child without the running state in the user view", () => {
		const display = summaryDisplay(child, read, clock);

		assert.notEqual(display.state, "running");
		assert.deepEqual(
			display.jobs?.map((row) => [row.state, row.note.startsWith("last known")]),
			[["none", true]],
		);
		assert.notEqual(rosterDisplayRow(child, read, clock).state, "running");
		assert.doesNotMatch(rosterDisplayRow(child, read, clock).text, /job running/);
	});
});
