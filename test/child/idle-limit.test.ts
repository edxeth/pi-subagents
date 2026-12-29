import type { ExtensionFactory } from "@earendil-works/pi-coding-agent";
import { publishRunningSubagentCount } from "../../src/child-run/nested-lifecycle.ts";
import { listForegroundCalls } from "../../src/child-state/foreground-bash-calls.ts";
import { LIMIT_MESSAGE_TYPE } from "../../src/child/limits/limit-message.ts";
import { type BackgroundJob, listJobs, stopJob } from "../../src/jobs/background-jobs.ts";
import { recordOpenQuestion, setWaitingForAnswer } from "../../src/messaging/questions/open-question.ts";
import { assert, createDeferred, describe, it } from "../support/index.ts";
import { eventually, jobsReach } from "../support/job-waits.ts";
import { IDLE_SECONDS, limitedChildSession } from "../support/limited-child-session.ts";
import { bashCall, codemodeCall, done, SILENT, waitingCommand } from "../support/movable-bash-session.ts";

type LimitedChild = Awaited<ReturnType<typeof limitedChildSession>>;

const NO_PARAMETERS = { type: "object", properties: {} } as const;

const IDLE = { idleSeconds: IDLE_SECONDS };

const CLOCK_STEP_SECONDS = 15;

function stallingTool(name: string, ends: "on-abort" | "never" = "on-abort") {
	const started = createDeferred<void>();
	const released = createDeferred<void>();

	const extension: ExtensionFactory = (pi) => {
		pi.registerTool({
			name,
			label: name,
			description: "Waits.",
			parameters: NO_PARAMETERS,
			async execute(_id, _params, signal) {
				started.resolve();

				if (ends === "on-abort") signal?.addEventListener("abort", () => released.resolve(), { once: true });
				await released.promise;

				return { content: [{ type: "text", text: "ended" }], details: {} };
			},
		});
	};

	return { extension, started: started.promise, release: () => released.resolve() };
}

const startCallsLater: ExtensionFactory = (pi) => {
	pi.on("tool_execution_start", () => {
		const noted = Date.now();

		while (Date.now() < noted + 5);
	});
};

function call(id: string, name: string) {
	return { type: "toolCall" as const, id, name, arguments: {} };
}

async function nextWakeUp(h: LimitedChild, count: number) {
	h.clock.skip(IDLE_SECONDS);
	await h.until(() => h.limitMessages().length >= count);

	return h.limitMessages()[count - 1] ?? "";
}

// WARNING: a job's output is dated by the real clock, which the skipped one runs ahead of: this is output in the middle of the limit that passes next.
async function nextWakeUpAfterOutput(h: LimitedChild, job: BackgroundJob, count: number) {
	job.outputAt = h.clock.now() + (IDLE_SECONDS / 2) * 1000;

	return nextWakeUp(h, count);
}

async function signs(h: LimitedChild) {
	const before = h.stamp();

	h.clock.skip(IDLE_SECONDS);
	await new Promise((resolve) => setImmediate(resolve));

	return h.stamp() !== before;
}

async function assertLeftAlone(h: LimitedChild) {
	assert.equal(await signs(h), true, "a sign of life at the limit");
	assert.equal(await signs(h), true, "and at the next one");
	assert.equal(h.limitMessages().length, 0);
	assert.equal(h.aborts(), 0);
}

void describe("a subagent at its idle limit (ADR 0012)", () => {
	void it("moves a silent bash call nested in a script to the background, and its exit message arrives later", async (t) => {
		const command = JSON.stringify(waitingCommand("go", 3));

		const h = await limitedChildSession(
			t,
			(_request, index) =>
				index === 0
					? [
							codemodeCall(
								"call-1",
								`await tools.bash({ command: ${command} }); await tools.bash({ command: "touch later" });`,
							),
						]
					: done(),
			IDLE,
		);

		const prompting = h.session.prompt("Build it.");
		const [running] = await h.running();

		assert.equal(running?.parentId, "call-1");
		await h.output(running.callId, "started");
		const text = await nextWakeUp(h, 1);
		const [job] = listJobs();

		assert.ok(job);
		assert.match(text, /gave no output for 10m/);
		assert.ok(text.includes(`moved it to background job ${job.id}`), text);
		assert.match(text, /later steps did not run/);
		assert.match(text, /You have no tool to look at it or to stop it/);
		assert.match(text, /wake-up 1 of 3/);
		assert.equal(job.state, "running", "the command itself was not stopped");
		await h.until(() => h.results().some((result) => result.id === "call-1"));
		assert.match(
			h.results()[0]?.text ?? "",
			/bash: the runtime moved this command to the background after .*idle limit of 10m/,
		);
		assert.equal(h.exists("later"), false);
		h.release("go");
		await prompting;
		assert.equal(h.aborts(), 0);
		assert.match(h.customMessages("background_command_exit").join(), /exited 3/);
	});

	void it("tells the agent that a command without output was silent, also when it started just after the clock did", async (t) => {
		const h = await limitedChildSession(
			t,
			(_request, index) => (index === 0 ? [bashCall("call-1", "sleep 600")] : done()),
			{ ...IDLE, extra: [startCallsLater] },
		);

		const prompting = h.session.prompt("Run it.");

		await h.running();

		while (listJobs().length === 0) {
			h.clock.skipToNextTimer();
			// oxlint-disable-next-line no-await-in-loop -- each timer is armed by the one before it
			await new Promise((resolve) => setImmediate(resolve));
		}

		await h.until(() => h.limitMessages().length > 0);
		const [text] = h.limitMessages();
		const [job] = listJobs();

		assert.ok(job);
		stopJob(job.id, { by: "agent" });
		await prompting;
		assert.match(text ?? "", /gave no output for 10m/);
	});

	void it("handles each of several silent bash calls as its own subject", async (t) => {
		const h = await limitedChildSession(
			t,
			(_request, index) =>
				index === 0 ? [bashCall("call-1", waitingCommand("one")), bashCall("call-2", waitingCommand("two"))] : done(),
			IDLE,
		);

		const prompting = h.session.prompt("Run both.");

		await h.running(2);
		const text = await nextWakeUp(h, 1);
		const jobs = listJobs();

		assert.equal(jobs.length, 2);
		assert.ok(
			jobs.every((job) => text.includes(`background job ${job.id}`)),
			text,
		);
		h.release("one");
		h.release("two");
		await prompting;
	});

	void it("aborts the run for a bash call that cannot move, and the run goes on with the message", async (t) => {
		process.env.PI_SUBAGENT_DISABLE_DURABLE_TURN = "1";
		t.after(() => delete process.env.PI_SUBAGENT_DISABLE_DURABLE_TURN);

		const h = await limitedChildSession(
			t,
			(_request, index) => (index === 0 ? [bashCall("call-1", waitingCommand("go"))] : done("went on")),
			IDLE,
		);

		const prompting = h.session.prompt("Build it.");

		await h.running();
		const text = await nextWakeUp(h, 1);

		await prompting;
		assert.match(text, /the runtime stopped them: bash/);
		assert.match(text, /could not move to the background \(this pi -p session has its durable turn turned off/);
		assert.doesNotMatch(text, /parent interrupted/);
		assert.equal(h.requests.length, 2, "the pi -p run went on after the abort");
		assert.equal(listJobs().length, 0);
	});

	void it("aborts a silent model request and goes on; after three in a row it signs no more until one completes", async (t) => {
		const h = await limitedChildSession(t, (_request, index) => (index < 4 ? SILENT : done("went on")), IDLE);
		const prompting = h.session.prompt("Think.");

		await h.until(() => h.requests.length === 1);
		const signed: boolean[] = [];

		for (const wakeUp of [1, 2, 3, 4]) {
			const before = h.stamp();
			// oxlint-disable-next-line no-await-in-loop -- each request follows the abort of the one before it
			const text = await nextWakeUp(h, wakeUp);

			assert.match(text, /Your model request gave nothing for 10m/);
			// oxlint-disable-next-line no-await-in-loop -- as above
			await h.until(() => h.requests.length === wakeUp + 1);
			signed.push(h.stamp() !== before);
		}

		const withheld = h.stamp();

		assert.deepEqual(signed, [true, true, false, false]);
		await prompting;
		assert.equal(h.aborts(), 4);
		assert.notEqual(h.stamp(), withheld, "the completed request is a sign of life again");
	});

	void it("does not take an abort by the runtime for an operator takeover: the pane still closes itself", async (t) => {
		const h = await limitedChildSession(t, (_request, index) => (index === 0 ? SILENT : done("went on")), {
			...IDLE,
			pane: { autoExit: true },
		});

		const prompting = h.session.prompt("Think.");

		await h.until(() => h.requests.length === 1);
		await nextWakeUp(h, 1);
		await prompting;
		await eventually(() => h.shutdowns() === 1, "the pane's own shutdown");
	});

	void it("writes no sign of life while an aborted call does not end", async (t) => {
		const stuck = stallingTool("stuck", "never");

		const h = await limitedChildSession(t, (_request, index) => (index === 0 ? [call("call-1", "stuck")] : done()), {
			...IDLE,
			extra: [stuck.extension],
		});

		const prompting = h.session.prompt("Call it.");

		await stuck.started;
		assert.equal(await signs(h), false, "the abort is requested, but the call goes on");
		assert.equal(await signs(h), false);
		assert.equal(h.limitMessages().length, 0);
		stuck.release();
		await prompting;
		assert.match(h.limitMessages()[0] ?? "", /the runtime stopped them: stuck/);
	});

	void it("moves an endless printer once its output alone has counted for three limits", async (t) => {
		const h = await limitedChildSession(
			t,
			(_request, index) =>
				index === 0 ? [bashCall("call-1", "while [ ! -f go ]; do echo tick; sleep 0.02; done")] : done(),
			IDLE,
		);

		const prompting = h.session.prompt("Watch it.");
		const [running] = await h.running();

		assert.ok(running);
		await h.output(running.callId, "tick");
		let halves = 0;

		while (h.limitMessages().length === 0 && halves < 20) {
			h.clock.skip(IDLE_SECONDS / 2);
			halves += 1;
			const ticks = h.updateCount(running.callId);

			// oxlint-disable-next-line no-await-in-loop -- the next output must arrive before time jumps on
			await h.until(() => h.updateCount(running.callId) > ticks || h.limitMessages().length > 0);
		}

		assert.equal(halves, 8, "three limits of output and then one without credit");
		assert.match(h.limitMessages()[0] ?? "", /still prints, but nothing else happened/);
		h.release("go");
		await prompting;
	});

	void it("does not call a tool silent that it stops because it only prints", async (t) => {
		const started = createDeferred<() => void>();

		const printer: ExtensionFactory = (pi) => {
			pi.registerTool({
				name: "printer",
				label: "printer",
				description: "Prints.",
				parameters: NO_PARAMETERS,
				async execute(_id, _params, signal, onUpdate) {
					started.resolve(() => onUpdate?.({ content: [{ type: "text", text: "tick" }], details: {} }));
					await new Promise((resolve) => signal?.addEventListener("abort", resolve, { once: true }));

					return { content: [{ type: "text", text: "ended" }], details: {} };
				},
			});
		};

		const h = await limitedChildSession(t, (_request, index) => (index === 0 ? [call("call-1", "printer")] : done()), {
			...IDLE,
			extra: [printer],
		});

		const prompting = h.session.prompt("Watch it.");
		const print = await started.promise;

		for (let halves = 0; halves < 20 && h.aborts() + h.limitMessages().length === 0; halves += 1) {
			const updates = h.updateCount("call-1");

			print();
			// oxlint-disable-next-line no-await-in-loop -- the output must arrive before time jumps on
			await h.until(() => h.updateCount("call-1") > updates || h.limitMessages().length > 0);
			h.clock.skip(IDLE_SECONDS / 2);
			// oxlint-disable-next-line no-await-in-loop -- as above, for the abort
			await new Promise((resolve) => setImmediate(resolve));
		}

		await prompting;
		assert.match(h.limitMessages()[0] ?? "", /still gave output, but nothing else happened.*stopped them: printer/);
		assert.doesNotMatch(h.limitMessages()[0] ?? "", /Nothing came/);
	});
});

void describe("the limits of a subagent after its computer slept (ADR 0012)", () => {
	const HOUR = 3600;

	void it("acts on an idle limit that passed during the sleep within one step of the clock", async (t) => {
		const h = await limitedChildSession(
			t,
			(_request, index) => (index === 0 ? [bashCall("call-1", waitingCommand("go"))] : done()),
			IDLE,
		);

		const prompting = h.session.prompt("Run it.");

		await h.running();
		h.clock.sleepComputer(HOUR);
		h.clock.skip(CLOCK_STEP_SECONDS);
		await eventually(() => h.limitMessages().length === 1, "the message of the idle limit");
		h.release("go");
		await prompting;
	});

	void it("starts a report phase that became due during the sleep within one step of the clock", async (t) => {
		const h = await limitedChildSession(
			t,
			(_request, index) => (index === 0 ? [bashCall("call-1", waitingCommand("go"))] : done("FINAL REPORT")),
			{ timeoutSeconds: 2 * HOUR },
		);

		const prompting = h.session.prompt("Run it.");

		await h.running();
		h.clock.sleepComputer(2 * HOUR - 60);
		h.clock.skip(CLOCK_STEP_SECONDS);
		await eventually(() => h.exitRecord()?.reason === "done", "the end of the report phase");
		await prompting;
	});

	void it("signs for a pane that waits for a person within one step, and writes nothing while no limit is due", async (t) => {
		const h = await limitedChildSession(t, () => done("Ready."), { ...IDLE, pane: { autoExit: false } });

		await h.session.prompt("Hello.");
		const before = h.stamp();

		h.clock.skip(CLOCK_STEP_SECONDS);
		h.clock.skip(CLOCK_STEP_SECONDS);
		assert.equal(h.stamp(), before, "nothing is due yet");
		h.clock.sleepComputer(HOUR);
		h.clock.skip(CLOCK_STEP_SECONDS);
		await eventually(() => h.stamp() !== before, "the sign of life after the sleep");
	});
});

void describe("background jobs at the idle limit (ADR 0012)", () => {
	void it("wakes the held agent about a silent job; text between never resets the count, and the third wake-up stops it", async (t) => {
		const h = await limitedChildSession(
			t,
			(_request, index) => (index === 0 ? [bashCall("call-1", "sleep 600")] : done("Still waiting.")),
			IDLE,
		);

		const prompting = h.session.prompt("Run it.");

		await h.running();
		await nextWakeUp(h, 1);
		await h.held(1);
		assert.match(await nextWakeUp(h, 2), /wake-up 2 of 3/);
		await h.held(2);
		const last = await nextWakeUp(h, 3);

		assert.match(last, /The runtime stops it now: this is wake-up 3 of 3/);
		await prompting;
		assert.equal(h.aborts(), 0);
		assert.match(h.customMessages("background_command_exit").join(), /stopped after/);
	});

	void it("leaves a job with a time limit of its own to that limit", async (t) => {
		const h = await limitedChildSession(
			t,
			(_request, index) => (index === 0 ? [bashCall("call-1", waitingCommand("go"), 7200)] : done("Waiting.")),
			IDLE,
		);

		const prompting = h.session.prompt("Run it.");

		await h.running();

		for (const wakeUp of [1, 2, 3, 4]) {
			// oxlint-disable-next-line no-await-in-loop -- each wake-up follows the hold of the one before it
			const text = await nextWakeUp(h, wakeUp);

			assert.match(text, /Its own time limit of 120m ends it/);
			// oxlint-disable-next-line no-await-in-loop -- as above
			await h.held(wakeUp);
		}

		const [job] = listJobs();

		assert.equal(job?.state, "running");
		h.release("go");
		await jobsReach(() => job?.state === "exited");
		await prompting;
	});

	void it("wakes an agent that has exec_command about a printing job at each limit, and never stops the job", async (t) => {
		const h = await limitedChildSession(
			t,
			(_request, index) => (index === 0 ? [bashCall("call-1", waitingCommand("go"))] : done("Waiting.")),
			{ ...IDLE, extra: [stallingTool("exec_command").extension] },
		);

		const prompting = h.session.prompt("Run it.");

		await h.running();
		await nextWakeUp(h, 1);
		await h.held(1);
		const [job] = listJobs();

		assert.ok(job);

		for (const wakeUp of [2, 3, 4, 5]) {
			// oxlint-disable-next-line no-await-in-loop -- each wake-up follows the hold of the one before it
			assert.match(await nextWakeUpAfterOutput(h, job, wakeUp), /prints, so this wake-up does not count/);
			// oxlint-disable-next-line no-await-in-loop -- as above
			await h.held(wakeUp);
		}

		assert.equal(job.state, "running");
		assert.equal(job.stopRequested, undefined);
		h.release("go");
		await prompting;
	});

	void it("stops a printing job at the third wake-up when the agent has no exec_command to stop it", async (t) => {
		const h = await limitedChildSession(
			t,
			(_request, index) => (index === 0 ? [bashCall("call-1", waitingCommand("go"))] : done("Waiting.")),
			IDLE,
		);

		const prompting = h.session.prompt("Watch it.");

		await h.running();
		assert.match(await nextWakeUp(h, 1), /wake-up 1 of 3 .*also when it still prints/);
		await h.held(1);
		const [job] = listJobs();

		assert.ok(job);
		assert.match(
			await nextWakeUpAfterOutput(h, job, 2),
			/last output 5m ago.*wake-up 2 of 3 .*also when it still prints/,
		);
		await h.held(2);
		assert.match(await nextWakeUpAfterOutput(h, job, 3), /The runtime stops it now: this is wake-up 3 of 3/);
		await prompting;
		assert.equal(job.state, "stopped");
	});

	void it("keeps the count over a /reload", async (t) => {
		const h = await limitedChildSession(
			t,
			(_request, index) => (index === 0 ? [bashCall("call-1", waitingCommand("go"))] : done("Waiting.")),
			{ ...IDLE, pane: { autoExit: true } },
		);

		const prompting = h.session.prompt("Run it.");

		await h.running();
		await nextWakeUp(h, 1);
		await prompting;
		await h.session.reload();
		assert.match(await nextWakeUp(h, 2), /wake-up 2 of 3/);
		assert.ok(h.session.extensionRunner.getMessageRenderer(LIMIT_MESSAGE_TYPE), "a pane draws the message as a card");
		h.release("go");
	});
});

void describe("a subagent that waits for something legitimate at its idle limit (ADR 0012)", () => {
	void it("acts on nothing while a dialog is open, also when no tool runs", async (t) => {
		const h = await limitedChildSession(t, (_request, index) => (index === 0 ? SILENT : done()), IDLE);
		const prompting = h.session.prompt("Ask.");

		await h.until(() => h.requests.length === 1);
		await h.session.extensionRunner.emit({ type: "ui_prompt_start", reason: "ui_prompt", kind: "confirm" });
		await assertLeftAlone(h);
		await h.session.extensionRunner.emit({ type: "ui_prompt_end", reason: "ui_prompt", kind: "confirm" });
		await nextWakeUp(h, 1);
		await prompting;
	});

	void it("acts on nothing while ask_user runs, beside a silent bash call", async (t) => {
		const form = stallingTool("ask_user");

		const h = await limitedChildSession(
			t,
			(_request, index) =>
				index === 0 ? [call("call-1", "ask_user"), bashCall("call-2", waitingCommand("go"))] : done(),
			{ ...IDLE, extra: [form.extension] },
		);

		const prompting = h.session.prompt("Ask.");

		await form.started;
		await h.running();
		await assertLeftAlone(h);
		assert.equal(listForegroundCalls().length, 1);
		form.release();
		h.release("go");
		await prompting;
	});

	void it("acts on nothing while it waits for its parent's answer, until the reply deadline", async (t) => {
		process.env.PI_SUBAGENT_REPLY_DEADLINE = String(IDLE_SECONDS * 2 + 60);
		t.after(() => delete process.env.PI_SUBAGENT_REPLY_DEADLINE);
		const waiting = stallingTool("wait_for_answer");

		const h = await limitedChildSession(
			t,
			(_request, index) => (index === 0 ? [call("call-1", "wait_for_answer")] : done()),
			{
				...IDLE,
				extra: [waiting.extension],
			},
		);

		const prompting = h.session.prompt("Ask your parent.");

		await waiting.started;
		recordOpenQuestion({ id: "m-1", body: "Which one?", askedAt: Date.now() });
		setWaitingForAnswer(true);
		await assertLeftAlone(h);
		await nextWakeUp(h, 1);
		await prompting;
	});

	void it("acts on nothing in a synchronous subagent call while that subagent runs", async (t) => {
		const launch = stallingTool("subagent");

		publishRunningSubagentCount(() => 1);
		t.after(() => publishRunningSubagentCount(() => 0));

		const h = await limitedChildSession(t, (_request, index) => (index === 0 ? [call("call-1", "subagent")] : done()), {
			...IDLE,
			extra: [launch.extension],
		});

		const prompting = h.session.prompt("Delegate.");

		await launch.started;
		await assertLeftAlone(h);
		launch.release();
		await prompting;
	});

	void it("acts on nothing while its own subagents hold the finished run, though a job runs too", async (t) => {
		const h = await limitedChildSession(
			t,
			(_request, index) => (index === 0 ? [bashCall("call-1", waitingCommand("go"))] : done()),
			IDLE,
		);

		const prompting = h.session.prompt("Delegate.");

		await h.running();
		await nextWakeUp(h, 1);
		await h.held(1);
		publishRunningSubagentCount(() => 1);
		t.after(() => publishRunningSubagentCount(() => 0));
		assert.equal(await signs(h), true);
		assert.equal(h.limitMessages().length, 1, "only the message of the move");
		h.release("go");
		await prompting;
	});

	void it("leaves an idle pane without auto-exit to its operator, also while a job runs", async (t) => {
		const h = await limitedChildSession(
			t,
			(_request, index) => (index === 0 ? [bashCall("call-1", waitingCommand("go"))] : done()),
			{ ...IDLE, pane: { autoExit: false } },
		);

		const prompting = h.session.prompt("Run it.");

		await h.running();
		const text = await nextWakeUp(h, 1);

		await prompting;
		assert.match(text, /does not wake you about it again/);
		assert.doesNotMatch(text, /at the third/);
		assert.equal(await signs(h), true);
		assert.equal(h.limitMessages().length, 1, "only the message of the move");
		h.release("go");
	});
});
