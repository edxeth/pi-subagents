import { outstandingWork } from "../../src/child-run/outstanding-work.ts";
import { listJobs } from "../../src/jobs/background-jobs.ts";
import { recordOpenQuestion, settlementOf } from "../../src/messaging/questions/open-question.ts";
import { assert, createDeferred, describe, it } from "../support/index.ts";
import { eventually } from "../support/job-waits.ts";
import { limitedChildSession, TIMEOUT_SECONDS } from "../support/limited-child-session.ts";
import {
	bashCall,
	done,
	type ModelScript,
	type ScriptedReply,
	waitingCommand,
} from "../support/movable-bash-session.ts";
import type { RunningSubagent } from "../../src/types.ts";

const REPORT_PHASE_SECONDS = 120;

const TO_REPORT_PHASE = TIMEOUT_SECONDS - REPORT_PHASE_SECONDS + 1;

const TIMED = { timeoutSeconds: TIMEOUT_SECONDS };

function ownSubagent(name: string, parentClosePolicy: RunningSubagent["parentClosePolicy"]) {
	const running: RunningSubagent = {
		id: name,
		name,
		task: "test",
		mode: "background",
		executionState: "running",
		deliveryState: "detached",
		parentClosePolicy,
		async: true,
		sessionFile: "child.jsonl",
		startTime: Date.now(),
		abortController: new AbortController(),
	};

	return running;
}

function reportThen(first: ReturnType<ModelScript>) {
	const script: ModelScript = (_request, index) =>
		index === 0 ? first : index === 1 ? [bashCall("late", "touch late")] : done("FINAL REPORT");

	return script;
}

void describe("the message at the warn threshold (ADR 0012)", () => {
	void it("reaches the agent and cancels nothing", async (t) => {
		const h = await limitedChildSession(
			t,
			(_request, index) =>
				index === 0
					? [bashCall("call-1", waitingCommand("go"))]
					: index === 1
						? [bashCall("call-2", "touch later")]
						: done(),
			{ ...TIMED, warnThreshold: "80" },
		);

		const prompting = h.session.prompt("Run it.");
		const [running] = await h.running();

		assert.ok(running);
		await h.output(running.callId, "started");
		h.clock.skip(TIMEOUT_SECONDS * 0.8 + 1);
		h.release("go");
		await prompting;
		assert.equal(h.limitMessages().length, 1);
		assert.match(h.limitMessages()[0] ?? "", /Nothing was stopped, and every tool still works/);
		assert.match(h.results()[0]?.text ?? "", /finished/, "the running call ended by itself");
		assert.equal(h.exists("later"), true, "tools still work");
		assert.equal(h.aborts(), 0);
	});

	for (const { autoExit, turns, what } of [
		{ autoExit: false, turns: 0, what: "starts no turn in a pane that waits for a person" },
		{ autoExit: true, turns: 1, what: "wakes the agent of a pane that ends by itself" },
	]) {
		void it(`${what}, while a job runs`, async (t) => {
			const h = await limitedChildSession(
				t,
				(_request, index) => (index === 0 ? [bashCall("call-1", waitingCommand("go"))] : done()),
				{ ...TIMED, idleSeconds: TIMEOUT_SECONDS * 0.8 - 60, warnThreshold: "80", pane: { autoExit } },
			);

			const prompting = h.session.prompt("Run it.");

			await h.running();
			h.clock.skip(TIMEOUT_SECONDS * 0.8 - 60);
			await prompting;
			const requests = h.requests.length;

			h.clock.skip(61);
			await eventually(() => h.limitMessages().some((text) => text.includes("Nothing was stopped")), "the message");
			await h.session.waitForIdle();
			assert.equal(h.requests.length - requests, turns);
			h.release("go");
		});
	}

	void it("does not come without a threshold", async (t) => {
		const h = await limitedChildSession(
			t,
			(_request, index) => (index === 0 ? [bashCall("call-1", waitingCommand("go"))] : done()),
			TIMED,
		);

		const prompting = h.session.prompt("Run it.");

		await h.running();
		h.clock.skip(TIMEOUT_SECONDS * 0.9);
		h.release("go");
		await prompting;
		assert.equal(h.limitMessages().length, 0);
	});
});

void describe("the report phase of a subagent (ADR 0012)", () => {
	void it("cancels the running call, refuses further ones, and ends a pi -p run with the report", async (t) => {
		const h = await limitedChildSession(t, reportThen([bashCall("call-1", waitingCommand("go"))]), TIMED);
		const prompting = h.session.prompt("Run it.");

		await h.running();
		h.clock.skip(TO_REPORT_PHASE);
		await prompting;
		assert.match(h.limitMessages()[0] ?? "", /The runtime stopped your running calls \(bash/);
		assert.equal(h.results().find((result) => result.id === "late")?.isError, true);
		assert.match(
			h.results().find((result) => result.id === "late")?.text ?? "",
			/Refused: this run is in its report phase/,
		);
		assert.equal(h.exists("late"), false);
		assert.equal(h.limitMessages().length, 1);
		assert.equal(h.exitRecord()?.reason, "done");
	});

	void it("asks a run that waits for its model without cancelling the request", async (t) => {
		const answer = createDeferred<ScriptedReply>();

		const h = await limitedChildSession(
			t,
			(_request, index) => (index === 0 ? answer.promise : done("FINAL REPORT")),
			TIMED,
		);

		const prompting = h.session.prompt("Think.");

		await h.until(() => h.requests.length === 1);
		h.clock.skip(TO_REPORT_PHASE);
		await new Promise((resolve) => setImmediate(resolve));
		answer.resolve([bashCall("late", "touch late")]);
		await prompting;
		assert.equal(h.aborts(), 0);
		assert.equal(h.limitMessages().length, 1);
		assert.equal(h.exists("late"), false);
		assert.equal(h.requests.length, 2);
		assert.match(JSON.stringify(h.requests[1]?.messages), /Tool calls are refused from now on/);
		assert.equal(h.exitRecord()?.reason, "done");
	});

	void it("stops the jobs of a held run and does not hold the run after the report", async (t) => {
		const h = await limitedChildSession(
			t,
			(_request, index) => (index === 0 ? [bashCall("call-1", "sleep 600")] : done("FINAL REPORT")),
			{ ...TIMED, idleSeconds: 600 },
		);

		const prompting = h.session.prompt("Run it.");

		await h.running();
		h.clock.skip(600);
		await h.held(1);
		const [job] = listJobs();

		assert.equal(job?.state, "running");
		h.clock.skip(TO_REPORT_PHASE);
		await prompting;
		await eventually(() => job?.state === "stopped", "the job's stop");
		assert.equal(h.exitRecord()?.reason, "done");
		assert.equal(h.customMessages("background_command_exit").length, 0, "no exit message starts another turn");
	});

	void it("stops its own subagents without waiting for their reports", async (t) => {
		const child = ownSubagent("helper", "terminate");
		const survivor = ownSubagent("survivor", "continue");

		const h = await limitedChildSession(
			t,
			(_request, index) => (index === 0 ? done("Waiting.") : done("FINAL REPORT")),
			TIMED,
		);

		t.after(() => outstandingWork.running.clear());
		outstandingWork.running.set(child.id, child);
		outstandingWork.running.set(survivor.id, survivor);
		const prompting = h.session.prompt("Delegate.");

		await h.held(1);
		h.clock.skip(TO_REPORT_PHASE);
		await prompting;
		assert.equal(child.abortController?.signal.aborted, true);
		assert.equal(child.allowSteerDelivery, false);
		assert.equal(
			survivor.abortController?.signal.aborted,
			false,
			"parent-close-policy: continue outlives this session",
		);
		assert.match(h.limitMessages()[0] ?? "", /subagent helper/);
	});

	void it("wakes an idle pane without auto-exit for the report, then closes it", async (t) => {
		const h = await limitedChildSession(t, (_request, index) => (index === 0 ? done("Ready.") : done("FINAL REPORT")), {
			...TIMED,
			pane: { autoExit: false },
		});

		await h.session.prompt("Hello.");
		assert.equal(h.shutdowns(), 0);
		h.clock.skip(TO_REPORT_PHASE);
		await eventually(() => h.shutdowns() === 1, "the pane's shutdown after the report");
		assert.equal(h.requests.length, 2);
	});

	void it("names a question that is still open in the request, ends the wait for its answer, and hands it to the parent", async (t) => {
		const h = await limitedChildSession(
			t,
			(_request, index) => (index === 0 ? [bashCall("call-1", waitingCommand("go"))] : done("FINAL REPORT")),
			TIMED,
		);

		const prompting = h.session.prompt("Run it.");

		await h.running();
		recordOpenQuestion({ id: "m-1", body: "May I drop the table?", askedAt: Date.now() });
		h.clock.skip(TO_REPORT_PHASE);
		await prompting;
		assert.match(h.limitMessages()[0] ?? "", /got no answer.*May I drop the table\?/);
		assert.deepEqual(settlementOf("m-1"), { as: "settled" });
		const record = h.exitRecord();

		assert.equal(record?.ping?.message, "May I drop the table?");
		assert.ok((record?.endedAt ?? 0) > 0, "a parent that looks late judges the end by this time");
	});

	for (const blocksResume of [true, false]) {
		void it(`records the verdict of the limit itself, for a parent that has exited (${blocksResume ? "block-resume" : "report"})`, async (t) => {
			const h = await limitedChildSession(t, reportThen(done("Ready.")), {
				...TIMED,
				blocksResume,
				pane: { autoExit: false },
			});

			await h.session.prompt("Hello.");
			assert.equal(h.verdict(), null, "nothing before the report phase");
			h.clock.skip(TO_REPORT_PHASE);
			await eventually(() => h.shutdowns() === 1, "the end of the report phase");
			assert.deepEqual(h.verdict(), {
				kind: "timeout",
				blocksResume,
				budget: { timeoutSeconds: TIMEOUT_SECONDS },
			});
		});
	}

	void it("records no verdict beside a session that is deleted with its run", async (t) => {
		const h = await limitedChildSession(t, reportThen([bashCall("call-1", waitingCommand("go"))]), {
			...TIMED,
			noSession: true,
		});

		const prompting = h.session.prompt("Run it.");

		await h.running();
		h.clock.skip(TO_REPORT_PHASE);
		await prompting;
		assert.equal(h.verdict(), null);
	});

	void it("goes on after a /reload: tools stay refused and the report is not asked again", async (t) => {
		const h = await limitedChildSession(t, reportThen(done("Ready.")), {
			...TIMED,
			pane: { autoExit: false },
		});

		await h.session.prompt("Hello.");
		h.clock.skip(TO_REPORT_PHASE);
		await eventually(() => h.shutdowns() === 1, "the first shutdown request");
		await h.session.reload();
		await h.session.prompt("One more thing.");
		assert.equal(h.exists("late"), false);
		assert.equal(h.limitMessages().length, 1);
	});
});
