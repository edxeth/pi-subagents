// oxlint-disable-next-line import/no-unassigned-import -- side-effect-only: the test baseline (environment reset)
import "../../../test/support/index.ts";
import assert from "node:assert/strict";
import { type TestContext, test } from "node:test";
import type { AgentSession } from "@earendil-works/pi-coding-agent";
import {
	activeReportEntries,
	lastAssistantIndex,
	type ParentHarness,
	parentSession,
	pressEscape,
	reportEntries,
	settle,
	until,
} from "../../../test/support/steer-escape-parent.ts";
import { createDeferred } from "../../../test/support/fixture-kit.ts";
import { holdTestInterrupt } from "../../../test/support/pending-interrupt.ts";
import { coordinatorChild, OUTPUT_TOKENS_PER_REPLY } from "../../../test/support/coordinator-child-session.ts";
import { getPublishedRunningSubagentCount } from "../../child-run/nested-lifecycle.ts";
import { IDLE_POLL_MS } from "../steer-survives-escape.ts";

function fakeIdlePoll(t: TestContext) {
	t.mock.timers.enable({ apis: ["setInterval"] });
}

async function passIdlePolls(t: TestContext, session: AgentSession, polls = 4) {
	if (polls === 0) return;
	t.mock.timers.tick(IDLE_POLL_MS);
	await settle(session);

	return passIdlePolls(t, session, polls - 1);
}

async function pollUntil(t: TestContext, session: AgentSession, condition: () => boolean, polls = 80) {
	if (condition() || polls === 0) return condition();
	await passIdlePolls(t, session, 1);

	return pollUntil(t, session, condition, polls - 1);
}

async function pollUntilResolved(t: TestContext, session: AgentSession, started: Promise<void>) {
	let resolved = false;

	void started.then(() => {
		resolved = true;

		return resolved;
	});

	return pollUntil(t, session, () => resolved);
}

for (const moment of ["during a tool call", "while the model replies"] as const) {
	void test(`a report queued ${moment} survives Escape: recorded once after the stopped run, no new turn`, async (t) => {
		const replying = moment === "while the model replies";

		const h = await parentSession(t, {
			mode: "tui",
			toolHonorsAbort: true,
			toolTurns: replying ? 0 : 1,
			holdsFirstReply: replying,
		});

		const run = h.session.prompt("Work.");
		await (replying ? h.replyStarted : h.slowTool.started(1));

		h.deliver("queued");
		const answeredAtEscape = h.answered;
		pressEscape(h.session);
		await run;
		await settle(h.session);

		const entries = reportEntries(h.session, "queued");
		assert.equal(entries.length, 1, "the report is in the parent's transcript once");
		const reportIndex = h.session.sessionManager.getEntries().indexOf(entries[0]);
		assert.ok(reportIndex > lastAssistantIndex(h.session), "the report follows the stopped run");
		assert.equal(h.agentStarts, 1, "the report did not start the run the user stopped");
		assert.equal(h.answered, answeredAtEscape, "no model request answered after the abort");
		assert.equal(h.session.isStreaming, false);
	});
}

void test("a report queued during a tool call that a parent's interrupt stopped keeps its turn (plan section 4)", async (t) => {
	const h = await parentSession(t, { mode: "tui", toolHonorsAbort: true, toolTurns: 1 });
	const run = h.session.prompt("Work.");
	await h.slowTool.started(1);

	h.deliver("queued");
	holdTestInterrupt();
	pressEscape(h.session);
	await run;
	await until(() => h.agentStarts === 2);
	await settle(h.session);

	assert.equal(h.agentStarts, 2, "the report starts the next run");
	assert.equal(reportEntries(h.session, "queued").length, 1, "the report is in the transcript once");
	assert.ok(h.lastRequest.includes("report queued"), "the next model request reads the report");
});

for (const arrival of ["while its tool unwinds", "after its last tool boundary"] as const) {
	void test(`a report that arrives after Escape, ${arrival}, is recorded once after the stopped run and not again by the next prompt`, async (t) => {
		const h = await parentSession(t, { mode: "tui", toolHonorsAbort: false });
		const run = h.session.prompt("Work.");
		await h.slowTool.started(1);

		pressEscape(h.session);

		if (arrival === "while its tool unwinds") h.deliver("late");
		else h.onAgentEnd(() => h.deliver("late"));
		h.slowTool.release(1);
		await run;
		await settle(h.session);

		assert.equal(reportEntries(h.session, "late").length, 1, "the report is in the transcript after the stopped run");
		assert.equal(h.agentStarts, 1, "the report did not start a new run");

		await h.session.prompt("Next.");
		await settle(h.session);
		assert.equal(reportEntries(h.session, "late").length, 1, "the next run does not repeat the report");
		assert.ok(h.lastRequest.includes("report late"), "the model reads the recorded report with the next prompt");
	});
}

for (const order of ["after", "before"] as const) {
	void test(`a report that arrives ${order} Escape while an asynchronous settle boundary waits is recorded once, also after the next prompt`, async (t) => {
		const h = await parentSession(t, { mode: "tui", toolHonorsAbort: true, toolTurns: 0, holdsSettleBoundary: 1 });
		const run = h.session.prompt("Work.");
		await h.settleBoundary.started;

		if (order === "before") h.deliver("boundary");
		pressEscape(h.session);

		if (order === "after") h.deliver("boundary");
		h.settleBoundary.release();
		await run;
		await settle(h.session);

		assert.equal(
			reportEntries(h.session, "boundary").length,
			1,
			"the report is in the transcript after the stopped run",
		);
		assert.equal(h.agentStarts, 1, "the report did not start a new run");

		await h.session.prompt("Next.");
		await settle(h.session);
		assert.equal(reportEntries(h.session, "boundary").length, 1, "the next run does not repeat the report");
	});
}

void test("a report that arrives while an asynchronous settle boundary waits reaches the model when nobody presses Escape", async (t) => {
	const h = await parentSession(t, { mode: "tui", toolHonorsAbort: true, toolTurns: 0, holdsSettleBoundary: 1 });
	const run = h.session.prompt("Work.");
	await h.settleBoundary.started;

	h.deliver("boundary");
	h.settleBoundary.release();
	await run;
	await settle(h.session);

	assert.equal(reportEntries(h.session, "boundary").length, 1);
	assert.equal(h.answered, 2, "the model answered after reading the report");
	assert.ok(h.lastRequest.includes("report boundary"));
});

void test("an auto-exit coordinator child writes done only after the model answered a report held across its settle boundary", async (t) => {
	const c = await coordinatorChild(t);
	const child = c.trackChild("held");
	const run = c.session.prompt("Coordinate.");
	await c.settleBoundary.started;

	assert.equal(getPublishedRunningSubagentCount(), 1, "the child was still counted when the first run ended");
	child.finish("report held");
	assert.ok(await until(() => getPublishedRunningSubagentCount() === 0), "the router took the child out of the count");
	assert.equal(reportEntries(c.session, "held").length, 0, "the adapter holds the report while the boundary waits");
	assert.equal(c.sidecar(), undefined);

	c.settleBoundary.release();
	await run;
	assert.ok(await until(() => c.sidecar() !== undefined && c.shutdowns > 0), "the coordinator ends after the report");
	await settle(c.session);

	assert.equal(c.agentStarts, 2, "the held report started its own agent loop after the first run settled");
	assert.equal(c.requests.length, 2);
	assert.ok(c.requests[1]?.messages.includes("report held"), "the second request carries the report");
	assert.equal(c.requests[1]?.sidecarAtStart, undefined, "no verdict existed when the response to the report started");
	assert.partialDeepStrictEqual(
		c.sidecar(),
		{ type: "done", outputTokens: 2 * OUTPUT_TOKENS_PER_REPLY },
		"the verdict counts the reply to the report",
	);
	assert.equal(reportEntries(c.session, "held").length, 1, "the report reached the transcript once");
	assert.equal(c.shutdowns, 1, "one shutdown request");
	assert.deepEqual(c.errors, []);
});

async function escapeWhileRunStarts(t: TestContext, h: ParentHarness, id: string, order: "before" | "after") {
	const startsBefore = h.agentStarts;
	const answeredBefore = h.answered;
	const run = h.session.prompt("Work.");
	await h.runStart.started;

	if (order === "before") {
		h.deliver(id);
		await passIdlePolls(t, h.session);
	}

	pressEscape(h.session);

	if (order === "after") h.deliver(id);
	h.runStart.release();
	await run;
	await settle(h.session);

	assert.equal(reportEntries(h.session, id).length, 1, "the report is in the transcript after the stopped run");
	assert.equal(h.agentStarts, startsBefore + 1, "the report did not start a new run");
	assert.equal(h.answered, answeredBefore, "no model request answered after the abort");

	await h.session.prompt("Next.");
	await settle(h.session);
	assert.equal(reportEntries(h.session, id).length, 1, "the next run does not repeat the report");
	assert.ok(h.lastRequest.includes(`report ${id}`), "the model reads the recorded report with the next prompt");
}

function firstReplyId(session: AgentSession) {
	const reply = session.sessionManager
		.getEntries()
		.find((entry) => entry.type === "message" && entry.message.role === "assistant");

	assert.ok(reply);

	return reply.id;
}

for (const order of ["before", "after"] as const) {
	void test(`a report that arrives ${order} Escape while an earlier extension's before_agent_start handler waits is recorded once, also after the next prompt`, async (t) => {
		fakeIdlePoll(t);

		const h = await parentSession(t, { mode: "tui", toolHonorsAbort: true, toolTurns: 0, holdsRunStart: 1 });

		await escapeWhileRunStarts(t, h, "starting", order);
	});
}

void test("a report that arrives while an earlier extension's before_agent_start handler waits reaches the model in that run when nobody presses Escape", async (t) => {
	const h = await parentSession(t, { mode: "tui", toolHonorsAbort: true, toolTurns: 0, holdsRunStart: 1 });
	const run = h.session.prompt("Work.");
	await h.runStart.started;

	h.deliver("starting");
	h.runStart.release();
	await run;
	await settle(h.session);

	assert.equal(reportEntries(h.session, "starting").length, 1);
	assert.equal(h.agentStarts, 1, "the report joined the starting run");
	assert.ok(h.lastRequest.includes("report starting"), "the model read the report");
});

for (const [phase, order] of [
	["a manual compaction", "after"],
	["a manual compaction", "before"],
	["a tree navigation", "after"],
	["a tree navigation", "before"],
] as const) {
	void test(`a report that arrives during ${phase} whose handlers Pi runs ${order} pi-subagents' still wakes the parent on the active branch`, async (t) => {
		const compaction = phase === "a manual compaction";

		const h = await parentSession(t, {
			mode: "tui",
			toolHonorsAbort: true,
			toolTurns: 0,
			phaseHandlersFirst: order === "before",
			...(compaction ? { beforeCompact: "hold" } : { beforeTree: "hold" }),
		});

		await h.session.prompt("First.");
		await h.session.prompt("Second.");
		await settle(h.session);
		const startsBefore = h.agentStarts;
		const answeredBefore = h.answered;

		const done = compaction
			? h.session.compact()
			: h.session.navigateTree(firstReplyId(h.session), { summarize: true });

		await (compaction ? h.compaction.started : h.treeNavigation.started);

		h.deliver("busy");
		(compaction ? h.compaction : h.treeNavigation).release();
		await done;
		assert.ok(await until(() => h.agentStarts > startsBefore), "the report started a run");
		await settle(h.session);

		assert.equal(reportEntries(h.session, "busy").length, 1);
		assert.equal(activeReportEntries(h.session, "busy").length, 1, "the report is on the active branch");
		assert.equal(h.agentStarts, startsBefore + 1, "the report started one run");
		assert.equal(h.answered, answeredBefore + 1, "the model answered the report");
		assert.ok(h.lastRequest.includes("report busy"), "the model read the report");
	});
}

function activeReportIndex(session: AgentSession, id: string) {
	const [entry] = activeReportEntries(session, id);

	return entry ? session.sessionManager.getBranch().indexOf(entry) : -1;
}

async function assertHeldPair(h: ParentHarness, escaped: boolean, ids = ["held-a", "held-b"]) {
	for (const id of ids) {
		assert.equal(reportEntries(h.session, id).length, 1, `report ${id} is in the transcript once after the wake`);
		assert.equal(activeReportEntries(h.session, id).length, 1, `report ${id} is on the active branch`);
	}

	for (const [index, id] of ids.slice(1).entries()) {
		assert.ok(
			activeReportIndex(h.session, ids[index]) < activeReportIndex(h.session, id),
			`report ${ids[index]} comes before report ${id} on the active branch`,
		);
	}

	if (escaped) {
		await h.session.prompt("Next.");
		await settle(h.session);

		for (const id of ids) {
			assert.equal(reportEntries(h.session, id).length, 1, `the next run does not repeat report ${id}`);
		}
	}

	for (const id of ids) assert.ok(h.lastRequest.includes(`report ${id}`), `the model reads report ${id}`);
}

for (const escaped of [true, false]) {
	void test(`two reports held during a manual compaction ${escaped ? "survive Escape during the wake they start: each recorded once, also after the next prompt" : "reach the model in order, each once, when nobody presses Escape"}`, async (t) => {
		fakeIdlePoll(t);

		const h = await parentSession(t, {
			mode: "tui",
			toolHonorsAbort: true,
			toolTurns: 0,
			beforeCompact: "hold",
			phaseHandlersFirst: true,
			holdsRunStart: 3,
		});

		await h.session.prompt("First.");
		await h.session.prompt("Second.");
		await settle(h.session);
		const startsBefore = h.agentStarts;
		const answeredBefore = h.answered;
		const done = h.session.compact();
		await h.compaction.started;

		h.deliver("held-a");
		h.deliver("held-b");
		h.compaction.release();
		await done;
		assert.ok(await pollUntilResolved(t, h.session, h.runStart.started), "the reports started the wake");
		await passIdlePolls(t, h.session);

		if (escaped) pressEscape(h.session);
		h.runStart.release();
		assert.ok(await pollUntil(t, h.session, () => !h.session.isStreaming), "the wake settled");
		await settle(h.session);

		assert.equal(h.agentStarts, startsBefore + 1, "the reports started one run");

		if (escaped) assert.equal(h.answered, answeredBefore, "no model request answered after the abort");
		await assertHeldPair(h, escaped);
	});
}

for (const escaped of [true, false]) {
	void test(`two reports held between agent loops and released when the run settles ${escaped ? "survive Escape during the wake they start: each recorded once, also after the next prompt" : "reach the model in order, each once, when nobody presses Escape"}`, async (t) => {
		fakeIdlePoll(t);

		const h = await parentSession(t, {
			mode: "tui",
			toolHonorsAbort: true,
			toolTurns: 0,
			holdsSettleBoundary: 1,
			holdsRunStart: 2,
		});

		const run = h.session.prompt("Work.");
		await h.settleBoundary.started;

		h.deliver("held-a");
		h.deliver("held-b");
		h.settleBoundary.release();
		assert.ok(await pollUntilResolved(t, h.session, h.runStart.started), "the reports started the wake");
		await passIdlePolls(t, h.session);
		const answeredAtEscape = h.answered;

		if (escaped) pressEscape(h.session);
		h.runStart.release();
		await run;
		await settle(h.session);
		await passIdlePolls(t, h.session);

		if (escaped) assert.equal(h.answered, answeredAtEscape, "no model request answered after the abort");
		assert.equal(h.agentStarts, 2, "the reports started one wake and no other run");
		await assertHeldPair(h, escaped);

		const startsBefore = h.agentStarts;
		h.deliver("idle-later");
		assert.ok(
			await pollUntil(t, h.session, () => h.agentStarts > startsBefore),
			"a later report to the idle parent still wakes it",
		);
	});
}

void test("two reports held between agent loops wait for a manual compaction an earlier agent_settled handler starts, then wake the parent once", async (t) => {
	fakeIdlePoll(t);

	const h = await parentSession(t, {
		mode: "tui",
		toolHonorsAbort: true,
		toolTurns: 0,
		holdsSettleBoundary: 3,
		beforeCompact: "hold",
	});

	await h.session.prompt("First.");
	await h.session.prompt("Second.");
	await settle(h.session);
	let compaction: Promise<unknown> | undefined;
	h.onSettled(async () => {
		compaction = h.session.compact();
		await h.compaction.started;
	});

	const run = h.session.prompt("Work.");
	await h.settleBoundary.started;
	h.deliver("held-a");
	h.deliver("held-b");
	h.settleBoundary.release();
	await run;
	await passIdlePolls(t, h.session);

	assert.equal(h.agentStarts, 3, "no report started a run while the compaction waits");
	assert.equal(reportEntries(h.session, "held-a").length + reportEntries(h.session, "held-b").length, 0);

	h.compaction.release();
	await compaction;
	assert.ok(await pollUntil(t, h.session, () => h.agentStarts > 3), "the reports started a run after the compaction");
	assert.ok(await pollUntil(t, h.session, () => !h.session.isStreaming), "the wake settled");
	await settle(h.session);

	assert.equal(h.agentStarts, 4, "the reports started one wake");
	await assertHeldPair(h, false);
});

for (const fresh of [true, false]) {
	void test(`two reports held for a wake that is still pending at a reload${fresh ? ", and a report sent through the new runtime," : ""} are recorded once each, in order, when Escape stops that wake, and nothing wakes the parent again`, async (t) => {
		fakeIdlePoll(t);

		const h = await parentSession(t, {
			mode: "tui",
			toolHonorsAbort: true,
			toolTurns: 0,
			holdsSettleBoundary: 1,
			holdsRunStart: 2,
		});

		const laterSettledStarted = createDeferred<void>();
		const laterSettledReleased = createDeferred<void>();

		h.onLaterSettled(async () => {
			laterSettledStarted.resolve();
			await laterSettledReleased.promise;
		});

		const run = h.session.prompt("Work.");
		await h.settleBoundary.started;
		h.deliver("held-a");
		h.deliver("held-b");
		h.settleBoundary.release();
		await laterSettledStarted.promise;
		await h.reload();

		if (fresh) h.deliver("held-c");
		laterSettledReleased.resolve();
		assert.ok(await pollUntilResolved(t, h.session, h.runStart.started), "the held reports started the wake");
		await passIdlePolls(t, h.session);
		const answeredAtEscape = h.answered;

		pressEscape(h.session);
		h.runStart.release();
		await run;
		await settle(h.session);
		await passIdlePolls(t, h.session);

		assert.equal(h.answered, answeredAtEscape, "no model request answered after the abort");
		assert.equal(h.agentStarts, 2, "the reports started one wake and no other run");
		await assertHeldPair(h, true, fresh ? ["held-a", "held-b", "held-c"] : ["held-a", "held-b"]);
	});
}

void test("a report held during a manual compaction still wakes the parent when a reload follows the compaction at once", async (t) => {
	const h = await parentSession(t, {
		mode: "tui",
		toolHonorsAbort: true,
		toolTurns: 0,
		beforeCompact: "hold",
		phaseHandlersFirst: true,
	});

	await h.session.prompt("First.");
	await h.session.prompt("Second.");
	await settle(h.session);
	const startsBefore = h.agentStarts;
	const done = h.session.compact();
	await h.compaction.started;

	h.deliver("compacted");
	h.compaction.release();
	await done;
	await h.reload();
	assert.ok(await until(() => h.agentStarts > startsBefore), "the report started a run after the reload");
	assert.ok(await until(() => !h.session.isStreaming), "the wake settled");
	await settle(h.session);

	assert.equal(reportEntries(h.session, "compacted").length, 1);
	assert.equal(activeReportEntries(h.session, "compacted").length, 1, "the report is on the active branch");
	assert.ok(h.lastRequest.includes("report compacted"), "the model read the report");
});

void test("a report Escape cleared is recorded once, without a turn, when a reload replaces pi-subagents before the stopped run's settle reaches it", async (t) => {
	fakeIdlePoll(t);

	const h = await parentSession(t, { mode: "tui", toolHonorsAbort: true });
	const earlierSettledStarted = createDeferred<void>();
	const earlierSettledReleased = createDeferred<void>();

	h.onSettled(async () => {
		earlierSettledStarted.resolve();
		await earlierSettledReleased.promise;
	});

	const run = h.session.prompt("Work.");
	await h.slowTool.started(1);
	h.deliver("cleared");
	pressEscape(h.session);
	await earlierSettledStarted.promise;
	await h.reload();
	earlierSettledReleased.resolve();
	await run;
	await settle(h.session);
	await passIdlePolls(t, h.session);

	assert.equal(reportEntries(h.session, "cleared").length, 1, "the report is in the transcript after the stopped run");
	assert.equal(h.agentStarts, 1, "the report did not start a new run");

	await h.session.prompt("Next.");
	await settle(h.session);
	assert.equal(reportEntries(h.session, "cleared").length, 1, "the next run does not repeat the report");
	assert.ok(h.lastRequest.includes("report cleared"), "the model reads the recorded report with the next prompt");
});

const PHASES_WITHOUT_RUN = [
	{
		phase: "a manual compaction",
		options: { beforeCompact: "hold" },
		runsBefore: 2,
		run: async (h: ParentHarness) => {
			const done = h.session.compact();
			await h.compaction.started;
			h.compaction.release();
			await done;
		},
	},
	{
		phase: "a manual compaction another extension cancelled",
		options: { beforeCompact: "cancel" },
		runsBefore: 2,
		run: async (h: ParentHarness) => {
			await assert.rejects(h.session.compact(), /Compaction cancelled/);
		},
	},
	{
		phase: "a tree navigation",
		options: { beforeTree: "hold" },
		runsBefore: 2,
		run: async (h: ParentHarness) => {
			const done = h.session.navigateTree(firstReplyId(h.session), { summarize: true });
			await h.treeNavigation.started;
			h.treeNavigation.release();
			await done;
		},
	},
	{
		phase: "a tree navigation another extension cancelled",
		options: { beforeTree: "cancel" },
		runsBefore: 2,
		run: async (h: ParentHarness) => {
			assert.equal((await h.session.navigateTree(firstReplyId(h.session), { summarize: true })).cancelled, true);
		},
	},
	{
		phase: "a tree navigation another extension cancelled, and one settled run",
		options: { beforeTree: "cancel" },
		runsBefore: 3,
		run: async (h: ParentHarness) => {
			assert.equal((await h.session.navigateTree(firstReplyId(h.session), { summarize: true })).cancelled, true);
			await h.session.prompt("Between.");
			await settle(h.session);
		},
	},
] as const;

for (const { phase, options, runsBefore, run } of PHASES_WITHOUT_RUN) {
	void test(`after ${phase}, a report that arrives while a run starts still survives Escape once`, async (t) => {
		fakeIdlePoll(t);

		const h = await parentSession(t, {
			mode: "tui",
			toolHonorsAbort: true,
			toolTurns: 0,
			holdsRunStart: runsBefore + 1,
			...options,
		});

		await h.session.prompt("First.");
		await h.session.prompt("Second.");
		await settle(h.session);
		await run(h);

		assert.equal(h.agentStarts, runsBefore);
		await escapeWhileRunStarts(t, h, "after-phase", "before");
	});
}

void test("a report held while Pi is busy without a run is recorded, without a turn, when the session shuts down", async (t) => {
	fakeIdlePoll(t);

	const h = await parentSession(t, {
		mode: "tui",
		toolHonorsAbort: true,
		toolTurns: 0,
		beforeCompact: "hold",
		phaseHandlersFirst: true,
	});

	await h.session.prompt("First.");
	await h.session.prompt("Second.");
	await settle(h.session);
	const startsBefore = h.agentStarts;
	const done = h.session.compact();
	await h.compaction.started;

	h.deliver("shutdown");
	await h.session.extensionRunner?.emit({ type: "session_shutdown", reason: "quit" });
	assert.equal(reportEntries(h.session, "shutdown").length, 1, "the report is recorded at shutdown");

	h.compaction.release();
	await done;
	await settle(h.session);
	await passIdlePolls(t, h.session);
	assert.equal(reportEntries(h.session, "shutdown").length, 1, "the report is not recorded again");
	assert.equal(h.agentStarts, startsBefore, "the report started no run");
});

void test("a report the parent already read is not recorded again when Escape stops a later step of the same run", async (t) => {
	const h = await parentSession(t, { mode: "tui", toolHonorsAbort: true, toolTurns: 2 });
	const run = h.session.prompt("Work.");
	await h.slowTool.started(1);

	h.deliver("read");
	h.slowTool.release(1);
	await h.slowTool.started(2);
	pressEscape(h.session);
	await run;
	await settle(h.session);

	assert.equal(reportEntries(h.session, "read").length, 1);
	assert.equal(h.agentStarts, 1);
});

void test("a report queued while the parent runs reaches the model at the next tool boundary when nobody presses Escape", async (t) => {
	const h = await parentSession(t, { mode: "tui", toolHonorsAbort: true });
	const run = h.session.prompt("Work.");
	await h.slowTool.started(1);

	h.deliver("steered");
	h.slowTool.release(1);
	await run;
	await settle(h.session);

	assert.equal(reportEntries(h.session, "steered").length, 1);
	assert.equal(h.agentStarts, 1, "the report continued the same run");
	assert.equal(h.answered, 2, "the model answered after reading the report");
});

void test("a report that arrives while the parent is idle still wakes it", async (t) => {
	const h = await parentSession(t, { mode: "tui", toolHonorsAbort: true });
	h.slowTool.release(1);
	await h.session.prompt("Work.");
	await settle(h.session);
	const answeredBefore = h.answered;

	h.deliver("idle");
	await settle(h.session);

	assert.equal(reportEntries(h.session, "idle").length, 1);
	assert.equal(h.agentStarts, 2, "the report started a run");
	assert.equal(h.answered, answeredBefore + 1, "the model answered the report");
});

void test("a report that arrives while the Escape-stopped run settles wakes the parent once, as for an idle parent", async (t) => {
	const h = await parentSession(t, { mode: "tui", toolHonorsAbort: true });
	h.onSettled(() => h.deliver("settling"));
	const run = h.session.prompt("Work.");
	await h.slowTool.started(1);

	pressEscape(h.session);
	await run;
	await settle(h.session);

	assert.equal(reportEntries(h.session, "settling").length, 1);
	assert.equal(h.agentStarts, 2, "the report started a run once the stopped run settled");
});

void test("outside the TUI an abort keeps queued steers, so the report is not recorded twice", async (t) => {
	const h = await parentSession(t, { mode: "print", toolHonorsAbort: true, toolTurns: 0, holdsFirstReply: true });
	const run = h.session.prompt("Work.");
	await h.replyStarted;

	h.deliver("kept");
	void h.session.abort();
	await run;
	await settle(h.session);
	await h.session.prompt("Next.");
	await settle(h.session);

	assert.equal(reportEntries(h.session, "kept").length, 1, "the report reached the transcript once");
});
