import type { TestContext } from "node:test";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { durableTurnHolding, installDurableTurn } from "../../src/runtime/durable-turn.ts";
import { formatElapsed } from "../../src/runtime/elapsed-format.ts";
import { parentMessageSink } from "../../src/runtime/parent-delivery.ts";
import { wireSubagentSteerBackWithDeps } from "../../src/runtime/running-registry.ts";
import { runningSubagents } from "../../src/runtime/state.ts";
import { listPendingLetters, takeReceipt, writeLetter } from "../../src/session/inbox.ts";
import type { RunningSubagent, SubagentResult } from "../../src/types.ts";
import { assert, createDeferred, type Deferred, describe, it, sleep } from "../support/index.ts";
import { letter, textOf, waitFor } from "../support/message-receiver-harness.ts";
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
function startChild(t: TestContext, pi: () => ExtensionAPI): FakeChild {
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
		sessionFile: `/sessions/${id}.jsonl`,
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

/** A print-mode session with this checkout's receiver and the durable turn, loaded after the receiver unless `order` says before. */
async function printSession(
	t: TestContext,
	mode: "print" | "tui" = "print",
	order: "before" | "after" = "after",
): Promise<{
	h: ReceiverSdkSession;
	pi: () => ExtensionAPI;
}> {
	let api: ExtensionAPI | undefined;

	const durableTurn = (pi: ExtensionAPI) => {
		api = pi;
		installDurableTurn(pi);
	};

	const h = await receiverSdkSession(t, { mode, [order]: [durableTurn] });

	return {
		h,
		pi: () => {
			assert.ok(api, "the durable turn extension loaded");

			return api;
		},
	};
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
});
