import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { TestContext } from "node:test";
import type { ExtensionAPI, ExtensionFactory } from "@earendil-works/pi-coding-agent";
import { AssistantMessageEventStream } from "@earendil-works/pi-ai/utils/event-stream";
import { ATTENTION_ALERT_MESSAGE_TYPE, installAttentionAlerts } from "../../src/runtime/attention-alerts.ts";
import { startJob, stopAllJobs, stopJob } from "../../src/runtime/background-jobs.ts";
import { durableTurnHolding, installDurableTurn } from "../../src/runtime/durable-turn.ts";
import { formatElapsed } from "../../src/runtime/elapsed-format.ts";
import { parentMessageSink } from "../../src/runtime/parent-delivery.ts";
import { wireSubagentSteerBackWithDeps } from "../../src/runtime/running-registry.ts";
import { remainingAttentionAlerts, startObservationTask } from "../../src/runtime/observation-ledger.ts";
import { runningSubagents } from "../../src/runtime/state.ts";
import { writeChildStateSidecar } from "../../src/session/child-state-sidecar.ts";
import { hasRunOpenMarker, installRunOpenMarker } from "../../src/session/run-open-marker.ts";
import { listPendingLetters, takeReceipt, writeLetter } from "../../src/session/inbox.ts";
import type { RunningSubagent, SubagentResult } from "../../src/types.ts";
import { assert, createDeferred, createTestDir, type Deferred, describe, it, sleep } from "../support/index.ts";
import { letter, textOf, waitFor } from "../support/message-receiver-harness.ts";
import { childStateFixture } from "../support/observation-sessions.ts";
import { type ReceiverSdkSession, receiverSdkSession } from "../support/receiver-sdk-session.ts";

/**
 * The durable turn (ticket 15; ADR 0006, "Delivery by receiver state"): a
 * print-mode (`pi -p`) session whose children still run does not settle its
 * run when its model ends a turn. Its `agent_before_settle` handler holds the
 * run until a child's report or a letter is queued for it, and Pi continues
 * the run with what was queued; once no child that reports to it is left,
 * the run settles and print mode disposes the session. A real Pi
 * `AgentSession` in print mode runs the boundary; the children are running
 * records whose reports go the way a watcher's do (`wireSubagentSteerBack`
 * through the parent sink).
 */

/** Long enough for a hold that should not end to show that it does not. */
const STILL_HELD_MS = 200;

interface FakeChild {
	running: RunningSubagent;
	report(summary: string): void;
}

let nextChild = 0;

/** A running child of this session whose report the durable turn waits for. */
function startChild(t: TestContext, pi: () => ExtensionAPI, sessionFile?: string): FakeChild {
	nextChild += 1;
	const id = `durable-${nextChild}`;
	const done: Deferred<SubagentResult> = createDeferred<SubagentResult>();

	const running: RunningSubagent = {
		id,
		name: `scout-${nextChild}`,
		task: "Look around.",
		mode: "background",
		executionState: "running",
		deliveryState: "detached",
		parentClosePolicy: "terminate",
		startTime: Date.now(),
		sessionFile: sessionFile ?? `/sessions/${id}.jsonl`,
	};

	runningSubagents.set(id, running);
	wireSubagentSteerBackWithDeps(parentMessageSink(pi()), running, done.promise, formatElapsed, () => {});
	t.after(() => runningSubagents.delete(id));

	return {
		running,
		report: (summary) =>
			done.resolve({
				name: running.name,
				task: running.task,
				summary,
				exitCode: 0,
				elapsed: 1000,
			}),
	};
}

/**
 * A print-mode session with this checkout's receiver and the durable turn, loaded after the receiver unless `order`
 * says before; `with` are installed in the same extension, after the durable turn unless `withFirst`.
 */
async function printSession(
	t: TestContext,
	mode: "print" | "tui" = "print",
	order: "before" | "after" = "after",
	options: { with?: ExtensionFactory[]; withFirst?: boolean; persisted?: boolean; dir?: string } = {},
): Promise<{
	h: ReceiverSdkSession;
	pi: () => ExtensionAPI;
}> {
	let api: ExtensionAPI | undefined;

	const durableTurn = async (pi: ExtensionAPI) => {
		api = pi;

		const others = options.with ?? [];

		// Load order is the point: Pi runs one event's handlers in the order they were registered.
		// oxlint-disable-next-line eslint/no-await-in-loop
		if (options.withFirst) for (const install of others) await install(pi);
		installDurableTurn(pi);

		// oxlint-disable-next-line eslint/no-await-in-loop
		if (!options.withFirst) for (const install of others) await install(pi);
	};

	const h = await receiverSdkSession(t, {
		mode,
		persisted: options.persisted,
		dir: options.dir,
		[order]: [durableTurn],
	});

	return {
		h,
		pi: () => {
			assert.ok(api, "the durable turn extension loaded");

			return api;
		},
	};
}

/** A running background job of this session whose report the durable turn waits for, reported as the tool reports it. */
function startJobFor(t: TestContext, pi: () => ExtensionAPI) {
	const dir = createTestDir();

	const job = startJob({
		command: "sleep 30",
		cwd: dir,
		logPathFor: (id) => join(dir, `${id}.log`),
		onEnd: (ended) =>
			parentMessageSink(pi()).sendMessage(
				{ customType: "background_command_exit", content: `Background job ${ended.id} ${ended.state}.`, display: true },
				{ deliverAs: "steer", triggerTurn: true },
			),
	});

	// The registry is the process's: a job left in it, ended or not, would change a later suite's forced exit.
	t.after(async () => {
		stopJob(job.id);
		await stopAllJobs();
	});

	return job;
}

/** The text of every job report the session holds, in order. */
function jobReportsInSession(h: ReceiverSdkSession): string[] {
	return h.session.sessionManager.getEntries().flatMap((entry) => {
		if (entry.type !== "custom_message" || entry.customType !== "background_command_exit") return [];

		return [textOf(entry.content)];
	});
}

/** The text of every child report the session holds, in order. */
function reportsInSession(h: ReceiverSdkSession): string[] {
	return h.session.sessionManager.getEntries().flatMap((entry) => {
		if (entry.type !== "custom_message" || entry.customType !== "subagent_result") return [];

		return [textOf(entry.content)];
	});
}

function settled(prompt: Promise<void>): () => boolean {
	let done = false;
	void prompt.then(() => (done = true));

	return () => done;
}

/** A child whose state sidecar shows a stuck streak, so a needs-attention alert is due for it. */
function failingChild(t: TestContext, h: ReceiverSdkSession, pi: () => ExtensionAPI): FakeChild {
	const child = startChild(t, pi, join(h.dir, "failing.jsonl"));
	startObservationTask(undefined);
	writeChildStateSidecar(
		child.running.sessionFile,
		childStateFixture({
			updatedAt: Date.now(),
			generation: "durable-turn-alert",
			callStreak: { kind: "same-failure", name: "flaky_probe", args: "{}", count: 4 },
		}),
	);

	return child;
}

const alertsIn = (h: ReceiverSdkSession): number =>
	h.session.sessionManager
		.getEntries()
		.filter((entry) => entry.type === "custom_message" && entry.customType === ATTENTION_ALERT_MESSAGE_TYPE).length;

/** Make the session's first model request fail for good (Pi's automatic retries are off here); returns the request count. */
function failFirstRequest(h: ReceiverSdkSession): () => number {
	const agent = h.session.agent;
	const original = agent.streamFunction;
	let requests = 0;

	agent.streamFunction = (model, context, options) => {
		requests += 1;

		if (requests > 1) return original(model, context, options);
		const stream = new AssistantMessageEventStream();

		const failed = {
			role: "assistant" as const,
			api: model.api,
			provider: model.provider,
			model: model.id,
			timestamp: Date.now(),
			stopReason: "error" as const,
			content: [],
			errorMessage: "Permanent fixture model failure",
			usage: {
				input: 0,
				output: 0,
				cacheRead: 0,
				cacheWrite: 0,
				totalTokens: 0,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
			},
		};

		stream.push({ type: "error", reason: "error", error: failed });
		stream.end(failed);

		return stream;
	};

	return () => requests;
}

void describe("the durable turn of a print-mode parent (ticket 15)", () => {
	void it("holds the run while children run, and continues it with each report as it arrives", async (t) => {
		const { h, pi } = await printSession(t);
		const first = startChild(t, pi);
		const second = startChild(t, pi);
		const prompt = h.session.prompt("Launch two scouts and report.");
		const isSettled = settled(prompt);

		await waitFor(() => durableTurnHolding(), "the hold");
		await sleep(STILL_HELD_MS);
		assert.equal(isSettled(), false, "the run does not settle while its children run");
		assert.equal(h.replies, 1);

		first.report("First scout found the config.");
		await waitFor(() => h.replies === 2, "a model request after the first report");
		await waitFor(() => durableTurnHolding(), "the hold after the first report");
		await sleep(STILL_HELD_MS);
		assert.equal(isSettled(), false, "one child still runs");

		second.report("Second scout found the tests.");
		await prompt;

		assert.equal(h.replies, 3, "one model request per report");
		const reports = reportsInSession(h);
		assert.equal(reports.length, 2);
		assert.match(reports[0], /First scout found the config/);
		assert.match(reports[1], /Second scout found the tests/);
		assert.equal(durableTurnHolding(), false);
	});

	void it("settles once no child that reports to it is left, also without a report", async (t) => {
		const { h, pi } = await printSession(t);
		const child = startChild(t, pi);
		const prompt = h.session.prompt("Launch a scout.");

		await waitFor(() => durableTurnHolding(), "the hold");
		// A child that leaves the registry without a report, as the parent's shutdown policy removes one.
		runningSubagents.delete(child.running.id);
		await prompt;

		assert.equal(h.replies, 1, "nothing was queued, so the run settles without another request");
		assert.equal(durableTurnHolding(), false);
	});

	void it("does not wait for a child whose report goes to a waiting tool call", async (t) => {
		const { h, pi } = await printSession(t);
		const child = startChild(t, pi);
		child.running.allowSteerDelivery = false;

		await h.session.prompt("Go.");

		assert.equal(h.replies, 1);
	});

	// ADR 0007: a background job reports like a child, so a run with only a job left stays open for its report.
	void it("holds the run while a background job runs, and continues it with the job's report", async (t) => {
		const { h, pi } = await printSession(t);
		const job = startJobFor(t, pi);
		const prompt = h.session.prompt("Run the long check in the background.");
		const isSettled = settled(prompt);

		await waitFor(() => durableTurnHolding(), "the hold");
		await sleep(STILL_HELD_MS);
		assert.equal(isSettled(), false, "the run does not settle while the job runs");
		assert.equal(h.replies, 1);

		stopJob(job.id);
		await prompt;

		assert.equal(h.replies, 2, "one model request for the job's report");
		assert.deepEqual(jobReportsInSession(h), [`Background job ${job.id} stopped.`]);
		assert.equal(durableTurnHolding(), false);
	});

	for (const order of ["after", "before"] as const) {
		void it(`shows a letter that arrives while a job holds the run (durable turn loaded ${order} the receiver)`, async (t) => {
			const { h, pi } = await printSession(t, "print", order);
			const job = startJobFor(t, pi);
			const prompt = h.session.prompt("Run the long check in the background.");
			await waitFor(() => durableTurnHolding(), "the hold");

			const note = letter({ body: "Also check the migrations folder." });
			writeLetter(h.inbox, note);
			await waitFor(() => h.replies === 2, "a model request with the letter");

			assert.deepEqual(h.letterIdsInSession(), [note.id]);
			await waitFor(() => durableTurnHolding(), "the hold after the letter");

			stopJob(job.id);
			await prompt;
			assert.equal(h.replies, 3);
		});
	}

	void it("ends the hold at session shutdown (Pi's print mode disposes the session on SIGTERM)", async (t) => {
		const { h, pi } = await printSession(t);
		startChild(t, pi);
		const prompt = h.session.prompt("Launch a scout.");

		await waitFor(() => durableTurnHolding(), "the hold");
		await h.session.extensionRunner.emit({
			type: "session_shutdown",
			reason: "quit",
		});
		await prompt;

		assert.equal(h.replies, 1);
		assert.equal(durableTurnHolding(), false);
	});

	void it("is off with PI_SUBAGENT_DISABLE_DURABLE_TURN=1: the run settles while the child runs", async (t) => {
		process.env.PI_SUBAGENT_DISABLE_DURABLE_TURN = "1";
		const { h, pi } = await printSession(t);
		startChild(t, pi);

		await h.session.prompt("Launch a scout.");

		assert.equal(h.replies, 1);
		assert.equal(durableTurnHolding(), false);
	});

	void it("never holds an interactive session, which a later report wakes instead", async (t) => {
		const { h, pi } = await printSession(t, "tui");
		startChild(t, pi);

		await h.session.prompt("Launch a scout.");

		assert.equal(h.replies, 1);
		assert.equal(durableTurnHolding(), false);
	});

	// Pi runs the boundary's handlers in extension load order; the receiver and the hold must agree either way.
	for (const order of ["after", "before"] as const) {
		void it(`shows a letter that arrives during the hold and continues the run with it (durable turn loaded ${order} the receiver)`, async (t) => {
			const { h, pi } = await printSession(t, "print", order);
			const child = startChild(t, pi);
			const prompt = h.session.prompt("Launch a scout.");
			await waitFor(() => durableTurnHolding(), "the hold");

			const note = letter({ body: "Also check the migrations folder." });
			writeLetter(h.inbox, note);
			await waitFor(() => h.replies === 2, "a model request with the letter");

			assert.deepEqual(h.letterIdsInSession(), [note.id]);
			assert.match(takeReceipt(h.inbox, note.id)?.detail ?? "", /^working|^running/);
			await waitFor(() => durableTurnHolding(), "the hold after the letter");

			child.report("Scout done.");
			await prompt;
			assert.equal(h.replies, 3);

			// The run has settled: print mode reads nothing more, and a later letter waits for a resume.
			const late = letter({ body: "Too late." });
			writeLetter(h.inbox, late);
			await sleep(STILL_HELD_MS);
			assert.equal(listPendingLetters(h.inbox).length, 1, "the late letter stays in the inbox");
		});
	}

	// Ticket 15 review round 1: a watched background child that is itself a print-mode parent. The child extension marks
	// its open runs (`src/session/run-open-marker.ts`); the hold is part of the run, so the mark covers it.
	void it("stays marked open while it holds, so its caller's watcher does not reap it, and clears the mark when the run settles", async (t) => {
		const dir = await mkdtemp(join(tmpdir(), "pi-durable-turn-marker-"));
		const sessionFile = join(dir, "child.jsonl");

		const { h, pi } = await printSession(t, "print", "after", {
			persisted: true,
			dir,
			with: [(api) => installRunOpenMarker(api, { PI_SUBAGENT_SESSION: sessionFile })],
		});

		t.after(() => rm(dir, { recursive: true, force: true }));
		const child = startChild(t, pi);
		const prompt = h.session.prompt("Launch a scout.");

		await waitFor(() => durableTurnHolding(), "the hold");
		assert.equal(hasRunOpenMarker(h.sessionFile), true, "the held run is marked");

		h.holdReplies();
		child.report("Scout done.");
		await waitFor(() => h.replies === 2, "the request with the report");
		assert.equal(hasRunOpenMarker(h.sessionFile), true, "the continued run stays marked until it settles");
		h.releaseReplies();
		await prompt;

		assert.equal(hasRunOpenMarker(h.sessionFile), false, "a settled run is no longer marked");
	});

	for (const order of ["before", "after"] as const) {
		void it(`keeps receiving letters for a child launched after the last report, in the same run (durable turn loaded ${order} the receiver)`, async (t) => {
			const { h, pi } = await printSession(t, "print", order);
			const first = startChild(t, pi);
			const prompt = h.session.prompt("Launch a scout, then a follow-up.");
			await waitFor(() => durableTurnHolding(), "the first hold");

			h.holdReplies();
			first.report("First scout done: launch a follow-up.");
			await waitFor(() => h.replies === 2, "the request with the first report");
			// The continuation launches a follow-up child before its turn ends.
			const second = startChild(t, pi);
			h.releaseReplies();
			await waitFor(() => durableTurnHolding(), "the hold for the follow-up child");

			const note = letter({ body: "The follow-up child needs guidance." });
			writeLetter(h.inbox, note);
			await waitFor(() => h.replies === 3, "a model request with the follow-up's letter");
			assert.deepEqual(h.letterIdsInSession(), [note.id]);

			second.report("Follow-up done.");
			await prompt;
			assert.equal(h.replies, 4);
		});

		// ADR 0007: a job started after the last child reported keeps the inbox watched, as a launched child does.
		void it(`keeps receiving letters for a background job started after the last report, in the same run (durable turn loaded ${order} the receiver)`, async (t) => {
			const { h, pi } = await printSession(t, "print", order);
			const first = startChild(t, pi);
			const prompt = h.session.prompt("Launch a scout, then run the long check in the background.");
			await waitFor(() => durableTurnHolding(), "the first hold");

			h.holdReplies();
			first.report("First scout done: run the long check.");
			await waitFor(() => h.replies === 2, "the request with the first report");
			// The continuation starts a background job before its turn ends.
			const job = startJobFor(t, pi);
			h.releaseReplies();
			await waitFor(() => durableTurnHolding(), "the hold for the job");

			const note = letter({ body: "The check needs guidance." });
			writeLetter(h.inbox, note);
			await waitFor(() => h.replies === 3, "a model request with the letter");
			assert.deepEqual(h.letterIdsInSession(), [note.id]);

			stopJob(job.id);
			await prompt;
			assert.equal(h.replies, 4);
		});
	}

	void it("lets an earlier handler's continue: true go on without waiting for the children", async (t) => {
		let asked = false;

		const continueOnce: ExtensionFactory = (pi) => {
			pi.on("agent_before_settle", (event) => {
				if (asked) return undefined;
				asked = true;

				return {
					entries: [
						...event.entries,
						{ type: "custom_message", customType: "probe", content: "Act now.", display: true },
					],
					continue: true,
				};
			});
		};

		const { h, pi } = await printSession(t, "print", "after", { with: [continueOnce], withFirst: true });
		const child = startChild(t, pi);
		const prompt = h.session.prompt("Launch a scout.");

		await waitFor(() => h.replies === 2, "the continued request");
		child.report("Scout done.");
		await prompt;
		assert.equal(h.replies, 3);
	});

	const ALERT_POLL_MS = 20;

	const alerts: ExtensionFactory = (pi) => installAttentionAlerts(pi, ALERT_POLL_MS);

	for (const withFirst of [false, true]) {
		const order = withFirst ? "before" : "after";

		void it(`delivers a needs-attention alert that is due before the hold (alerts loaded ${order} the durable turn)`, async (t) => {
			const { h, pi } = await printSession(t, "print", "after", { with: [alerts], withFirst });
			const child = failingChild(t, h, pi);
			const prompt = h.session.prompt("Launch a scout.");

			await waitFor(() => alertsIn(h) === 1 && h.replies === 2, "the alert and a request with it");
			child.report("Scout done.");
			await prompt;
		});

		void it(`delivers a needs-attention alert that becomes due during the hold (alerts loaded ${order} the durable turn)`, async (t) => {
			const { h, pi } = await printSession(t, "print", "after", { with: [alerts], withFirst });
			const child = startChild(t, pi, join(h.dir, "late.jsonl"));
			const prompt = h.session.prompt("Launch a scout.");
			await waitFor(() => durableTurnHolding(), "the hold");

			startObservationTask(undefined);
			writeChildStateSidecar(
				child.running.sessionFile,
				childStateFixture({
					updatedAt: Date.now(),
					generation: "durable-turn-late-alert",
					callStreak: { kind: "same-failure", name: "flaky_probe", args: "{}", count: 4 },
				}),
			);
			await waitFor(() => alertsIn(h) === 1 && h.replies === 2, "the alert and a request with it");

			child.report("Scout done.");
			await prompt;
		});
	}

	// README "Stuck signs and needs-attention alerts": the run continues once, with every alert due by then. Under Pi's
	// default steering mode (one-at-a-time) one steer per alert would cost one continuation each.
	for (const [when, withFirst] of [
		["before", true],
		["before", false],
		["during", false],
		["during", true],
	] as const) {
		void it(`continues the run once for two alerts that are due ${when} the hold (alerts loaded ${withFirst ? "before" : "after"} the durable turn)`, async (t) => {
			const { h, pi } = await printSession(t, "print", "after", { with: [alerts], withFirst });

			const children = [
				startChild(t, pi, join(h.dir, "stuck-1.jsonl")),
				startChild(t, pi, join(h.dir, "stuck-2.jsonl")),
			];

			const markStuck = () => {
				startObservationTask(undefined);

				for (const [index, child] of children.entries()) {
					writeChildStateSidecar(
						child.running.sessionFile,
						childStateFixture({
							updatedAt: Date.now(),
							generation: `durable-turn-two-alerts-${index}`,
							callStreak: { kind: "same-failure", name: "flaky_probe", args: "{}", count: 4 },
						}),
					);
				}
			};

			if (when === "before") markStuck();
			const prompt = h.session.prompt("Launch two scouts.");

			if (when === "during") {
				await waitFor(() => durableTurnHolding(), "the hold");
				markStuck();
			}

			await waitFor(() => alertsIn(h) === 2 && durableTurnHolding(), "both alerts and the next hold");
			await sleep(STILL_HELD_MS);
			assert.equal(h.replies, 2, "the first request and one continuation for both alerts");
			assert.equal(remainingAttentionAlerts(), 6, "both alerts charge the per-task budget once");

			for (const child of children) child.report("Scout done.");
			await prompt;
		});
	}

	// README "Stuck signs and needs-attention alerts": a run that ended in an error records an alert without continuing.
	// The durable turn holds only after a completed run (design-decision.md, round 3), so an error ends the run as
	// before ticket 15 and a due alert is recorded at its boundary, not staged into a held continuation.
	for (const withFirst of [true, false]) {
		void it(`does not hold a run that ended in an error; a due alert is recorded once without another request (alerts loaded ${withFirst ? "before" : "after"} the durable turn)`, async (t) => {
			const { h, pi } = await printSession(t, "print", "after", { with: [alerts], withFirst });
			const requests = failFirstRequest(h);
			const child = failingChild(t, h, pi);
			const prompt = h.session.prompt("Launch a scout.");
			const isSettled = settled(prompt);

			try {
				await waitFor(isSettled, "the end of the failed run, without a hold");
				assert.equal(requests(), 1, "no second model request after the error");
				assert.equal(alertsIn(h), 1, "the alert is recorded once");
				assert.equal(remainingAttentionAlerts(), 7, "and charged once");
				assert.equal(runningSubagents.has(child.running.id), true, "the child still ran when the run ended");
			} finally {
				runningSubagents.delete(child.running.id);
				await prompt;
			}
		});
	}
});
