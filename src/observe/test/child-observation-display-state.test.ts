import { formatSummary, rosterDisplayRow, summaryDisplay } from "../child-observation.ts";
import type { ObservedChild } from "../child-state-health.ts";
import type { ChildStateRead, ChildStateSnapshot } from "../../child-state/child-state-sidecar.ts";
import { assert, createTestDir, describe, it, join } from "../../../test/support/index.ts";
import { childStateFixture, OBSERVATION_T0 } from "../../../test/support/observation-sessions.ts";

const child: ObservedChild = {
	id: "a1b2",
	name: "worker",
	agent: "scout",
	mode: "background",
	startTime: OBSERVATION_T0 - 60_000,
	sessionFile: join(createTestDir(), "child.jsonl"),
};

function ok(state: ChildStateSnapshot) {
	return { kind: "ok", raw: JSON.stringify(state), state } satisfies ChildStateRead;
}

function clock(alive: boolean) {
	return { now: OBSERVATION_T0 + 30_000, isProcessAlive: () => alive };
}

const recovered = childStateFixture({
	state: "idle",
	since: OBSERVATION_T0 + 20_000,
	updatedAt: OBSERVATION_T0 + 20_000,
	lastError: { source: "edit", message: "old text not found", at: OBSERVATION_T0 + 10_000 },
	outputLines: ["All work succeeded after retry"],
});

void describe("user view state of a child follows current evidence (review F8)", () => {
	void it("shows an idle child whose earlier call failed as done, with the failure as the last failure", () => {
		const display = summaryDisplay(child, ok(recovered), clock(true));

		assert.equal(display.state, "ok");
		assert.match(display.failure ?? "", /old text not found/);
		assert.equal(rosterDisplayRow(child, ok(recovered), clock(true)).state, "ok");
	});

	void it("does not show an exited child with no recorded outcome as a success", () => {
		const exited = childStateFixture({ state: "exited", updatedAt: OBSERVATION_T0 + 20_000 });

		assert.notEqual(summaryDisplay(child, ok(exited), clock(false)).state, "ok");
		assert.notEqual(rosterDisplayRow(child, ok(exited), clock(false)).state, "ok");
	});

	void it("calls a dead child's tool last known, not running", () => {
		const stale = childStateFixture({
			pid: 12_345,
			updatedAt: OBSERVATION_T0 + 20_000,
			runningTools: [{ id: "c", name: "bash", args: "{}", startedAt: OBSERVATION_T0 + 10_000 }],
		});

		const row = rosterDisplayRow(child, ok(stale), clock(false));

		assert.doesNotMatch(row.text, /running/);
		assert.match(row.text, /last known/);
		assert.notEqual(row.state, "running");
	});

	void it("shows an idle child with a running job as running, not as done", () => {
		const busy = childStateFixture({
			state: "idle",
			jobs: [
				{
					id: "j-1",
					command: "npm run build",
					state: "running",
					startedAt: OBSERVATION_T0,
					logPath: "/tmp/j-1.log",
				},
			],
		});

		assert.equal(summaryDisplay(child, ok(busy), clock(true)).state, "running");
		assert.equal(rosterDisplayRow(child, ok(busy), clock(true)).state, "running");
	});

	void it("shows a member whose record says it ended as ended, though its last state file names a live pid (PID reuse)", () => {
		const ended: ObservedChild = { ...child, place: { path: "parent/worker", alertsGoTo: "parent", exited: true } };

		const busy = childStateFixture({
			state: "tools",
			pid: 12_345,
			updatedAt: OBSERVATION_T0 + 20_000,
			runningTools: [
				{
					id: "c",
					name: "bash",
					args: "{}",
					startedAt: OBSERVATION_T0 + 10_000,
					output: "old",
					outputAt: OBSERVATION_T0 + 11_000,
				},
			],
		});

		const display = summaryDisplay(ended, ok(busy), clock(true));
		const row = rosterDisplayRow(ended, ok(busy), clock(true));

		assert.notEqual(display.state, "running");
		assert.doesNotMatch(display.headline, /running \d/);
		assert.match(display.headline, /last known/);
		assert.equal(display.call, undefined);
		assert.equal(display.output, undefined);
		assert.notEqual(row.state, "running");
		assert.match(row.text, /last known/);
		assert.match(formatSummary(ended, ok(busy), clock(true)), /^state: exited/m);
	});
});
