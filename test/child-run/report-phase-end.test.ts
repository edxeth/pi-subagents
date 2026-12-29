import { routeSubagentOutcome } from "../../src/child-run/result-router.ts";
import {
	readSubagentTimeoutSidecar,
	writeSubagentTimeoutSidecar,
} from "../../src/child-run/timeout/timeout-sidecar.ts";
import { type ChildStateSnapshot, writeChildStateSidecar } from "../../src/child-state/child-state-sidecar.ts";
import type { RunningSubagent, SubagentResult } from "../../src/types.ts";
import { CHILD_MODES, childStateAt, runningCall, watchLimitedChild } from "../support/limited-child.ts";
import { recordingParent } from "../support/parent-messages.ts";
import { assert, describe, it } from "../support/index.ts";

const REPORT_PHASE_AT_S = 100 - 0.2 * 100;

const HUNDRED_SECONDS = { timeoutBudget: { timeoutSeconds: 100 } };

const BLOCKED = { ...HUNDRED_SECONDS, timeoutBlocksResume: true };

const VERDICT = { kind: "timeout", blocksResume: true, budget: { timeoutSeconds: 100 } } as const;

function delivered(running: RunningSubagent, result: SubagentResult) {
	const parent = recordingParent();
	const outcome = routeSubagentOutcome({ pi: parent.pi, running, result });

	return {
		status: outcome.kind === "ping" ? "needs input" : outcome.completed.status,
		text: parent.sent[0]?.content ?? "",
	};
}

for (const mode of CHILD_MODES) {
	void describe(`the end of a ${mode} run with a time limit (ADR 0012)`, () => {
		void it("completes a run that ends in its report phase, with a note and the verdict that blocks a resume", async (t) => {
			const child = watchLimitedChild(t, mode, BLOCKED);

			await child.runUntil(REPORT_PHASE_AT_S - 0.1);
			assert.equal(child.running.reportPhaseOpen, undefined);
			await child.runUntil(REPORT_PHASE_AT_S + 0.1);
			assert.equal(child.running.reportPhaseOpen, true);
			await child.runUntil(90);
			assert.deepEqual(child.stopSeconds, [], "the report phase stops nothing");

			child.say("Imported 3 of 5 tables.");
			child.exit(0, { type: "done" });
			const result = await child.settle(5);
			const { status, text } = delivered(child.running, result);

			assert.equal(status, "completed");
			assert.equal(result.timedOut, undefined);
			assert.match(text, /its time limit ended it[^]*does not allow a resume[^]*Imported 3 of 5 tables\./);
			assert.deepEqual(readSubagentTimeoutSidecar(child.sessionFile), VERDICT);
		});

		void it("leaves no limit note and no verdict on a run that ends just before its report phase", async (t) => {
			const child = watchLimitedChild(t, mode, BLOCKED);

			await child.runUntil(REPORT_PHASE_AT_S - 0.1);
			child.say("Imported every table.");
			child.exit(0, { type: "done" });
			const result = await child.settle(5);

			assert.equal(result.endedInReportPhase, undefined);
			assert.equal(result.timeoutBlocksResume, undefined);
			assert.equal(readSubagentTimeoutSidecar(child.sessionFile), null);
		});

		void it("knows from the exit record that a run ended in its report phase while the parent could not look", async (t) => {
			const child = watchLimitedChild(t, mode, BLOCKED);
			const { startTime } = child.running;

			await child.runUntil(70);
			child.sleepComputer(20);
			child.say("Imported 3 of 5 tables.");
			child.exit(0, { type: "done", endedAt: startTime + 85_000 });
			const result = await child.settle(5);

			assert.match(delivered(child.running, result).text, /its time limit ended it/);
			assert.deepEqual(readSubagentTimeoutSidecar(child.sessionFile), VERDICT);
		});

		void it("takes a question asked before the report phase as needs input, also when the parent looks later", async (t) => {
			const child = watchLimitedChild(t, mode, BLOCKED);
			const { startTime } = child.running;

			await child.runUntil(85);
			child.exit(0, {
				type: "ping",
				name: "limited-child",
				message: "Drop the old rows?",
				endedAt: startTime + 79_000,
			});
			const result = await child.settle(5);

			assert.equal(delivered(child.running, result).status, "needs input");
			assert.equal(readSubagentTimeoutSidecar(child.sessionFile), null);
		});

		void it("knows a crash in the report phase, which leaves no exit record, from the child's own verdict", async (t) => {
			const child = watchLimitedChild(t, mode, BLOCKED);

			await child.runUntil(70);
			child.sleepComputer(20);
			writeSubagentTimeoutSidecar(child.sessionFile, VERDICT);
			child.exit(1);
			const result = await child.settle(5);

			assert.match(delivered(child.running, result).text, /does not allow a resume/);
		});

		void it("does not take a crash before the report phase for one in it because the parent looked late", async (t) => {
			const child = watchLimitedChild(t, mode, BLOCKED);

			await child.runUntil(70);
			child.sleepComputer(20);
			await child.runUntil(90.1);
			child.exit(1);
			const result = await child.settle(5);

			assert.equal(delivered(child.running, result).status, "failed");
			assert.equal(readSubagentTimeoutSidecar(child.sessionFile), null);
		});

		void it("stops a child at its time limit, also when the computer woke up in the last second before it", async (t) => {
			const child = watchLimitedChild(t, mode, HUNDRED_SECONDS);

			await child.runUntil(70);
			child.sleepComputer(29.5);
			await child.settle(5);

			assert.deepEqual(child.stopSeconds, [100]);
		});

		void it("fails a run that crashes in its report phase, and still writes the verdict", async (t) => {
			const child = watchLimitedChild(t, mode, BLOCKED);

			await child.runUntil(85);
			child.exit(1);
			const result = await child.settle(5);
			const { status, text } = delivered(child.running, result);

			assert.equal(status, "failed");
			assert.match(text, /time limit of 100s was almost used up[^]*does not allow a resume/);
			assert.deepEqual(readSubagentTimeoutSidecar(child.sessionFile), VERDICT);
		});

		void it("blocks a resume also after a cancel in its report phase", async (t) => {
			const child = watchLimitedChild(t, mode, BLOCKED);

			await child.runUntil(85);
			child.cancel();
			const result = await child.settle(10);

			assert.equal(delivered(child.running, result).status, "cancelled");
			assert.deepEqual(readSubagentTimeoutSidecar(child.sessionFile), VERDICT);
		});

		void it("puts a question recorded in the report phase into the completed report", async (t) => {
			const child = watchLimitedChild(t, mode, HUNDRED_SECONDS);

			await child.runUntil(85);
			child.say("Imported 3 of 5 tables.");
			child.exit(0, { type: "ping", name: "limited-child", message: "Drop the old rows?" });
			const result = await child.settle(5);
			const { status, text } = delivered(child.running, result);

			assert.equal(status, "completed");
			assert.equal(result.ping, undefined);
			assert.match(text, /Imported 3 of 5 tables\.[^]*Drop the old rows\?/);
			assert.equal(readSubagentTimeoutSidecar(child.sessionFile)?.kind, "timeout");
		});

		void it("does not repeat an open question that the report names itself", async (t) => {
			const child = watchLimitedChild(t, mode, HUNDRED_SECONDS);

			await child.runUntil(85);
			child.say("Imported 3 of 5 tables. Still open: Drop the old rows?");
			child.exit(0, { type: "ping", name: "limited-child", message: "Drop the old rows?" });
			const { text } = delivered(child.running, await child.settle(5));

			assert.equal(text.split("Drop the old rows?").length - 1, 1);
		});

		void it("stops and fails a child that still runs at its time limit, however recent its output is", async (t) => {
			const child = watchLimitedChild(t, mode, { timeoutBudget: { timeoutSeconds: 100, idleTimeoutSeconds: 60 } });

			for (let second = 5; second < 100; second += 10) {
				// oxlint-disable-next-line eslint/no-await-in-loop -- Each output follows the one before it.
				await child.runUntil(second);
				child.say(`Table ${second}.`);
				child.signOfLife();
			}

			await child.runUntil(99.9);
			child.say("Almost done.");
			child.signOfLife();
			const result = await child.settle(5);

			assert.deepEqual(child.stopSeconds, [100]);
			assert.match(result.summary, /Almost done\./, "the partial work reaches the parent");
			assert.equal(result.timedOut, "timeout");
			assert.equal(result.endedInReportPhase, undefined);
			assert.equal(delivered(child.running, result).status, "failed");
		});

		const works: Array<{ what: string; state: (startedAt: number) => Partial<ChildStateSnapshot>; named: RegExp }> = [
			{
				what: "the command nested in a script",
				state: (startedAt) => ({
					runningTools: [
						runningCall({ id: "script", name: "codemode", args: '{"code":"await tools.bash()"}', startedAt }),
						runningCall({
							id: "nested",
							name: "bash",
							args: '{"command":"npm test"}',
							startedAt: startedAt + 10_000,
							parentId: "script",
						}),
					],
				}),
				named: /this was still running: bash `npm test` \(for 1m 20s\)\./,
			},
			{
				what: "the model request",
				state: (startedAt) => ({ state: "waiting-model", since: startedAt }),
				named: /this was still running: a request to its model \(for 1m 30s\)\./,
			},
			{
				what: "the background job",
				state: (startedAt) => ({
					state: "idle",
					jobs: [{ id: "j-1a2b", command: "make all", state: "running", startedAt, logPath: "/tmp/j.log" }],
				}),
				named: /this was still running: background job `make all` \(for 1m 30s\)\./,
			},
		];

		for (const { what, state, named } of works) {
			void it(`names ${what} that ran at the stop`, async (t) => {
				const child = watchLimitedChild(t, mode, HUNDRED_SECONDS);

				await child.runUntil(10);
				writeChildStateSidecar(child.sessionFile, childStateAt(Date.now(), state(Date.now())));
				const result = await child.settle(100);

				assert.match(delivered(child.running, result).text, named);
			});
		}
	});
}

void it("fails a pane run whose terminal vanishes in its report phase, and still writes the verdict", async (t) => {
	const child = watchLimitedChild(t, "interactive", BLOCKED);

	await child.runUntil(85);
	child.losePane("Failed to read subagent surface");
	const result = await child.settle(5);
	const { status, text } = delivered(child.running, result);

	assert.equal(status, "failed");
	assert.match(text, /does not allow a resume/);
	assert.deepEqual(readSubagentTimeoutSidecar(child.sessionFile), VERDICT);
});

void it("ends a background child that lingers after the report of its report phase, and completes its run", async (t) => {
	const child = watchLimitedChild(
		t,
		"background",
		{ ...HUNDRED_SECONDS, autoExit: true },
		{ code: 0, record: { type: "done" } },
	);

	await child.runUntil(85);
	child.say("Imported 3 of 5 tables.");
	const result = await child.settle(5);

	assert.equal(child.stopSeconds.length, 1);
	assert.equal(result.summarySource, "watcher-reaped");
	assert.deepEqual(result.endedInReportPhase, { seconds: 100 });
	assert.equal(delivered(child.running, result).status, "completed");
});
