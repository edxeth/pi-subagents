import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { TestContext } from "node:test";
import { test } from "node:test";
import type { Api, AssistantMessage, Model } from "@earendil-works/pi-ai";
import { AssistantMessageEventStream } from "@earendil-works/pi-ai/utils/event-stream";
import {
	type AgentSession,
	createAgentSession,
	DefaultResourceLoader,
	type ExtensionAPI,
	ModelRuntime,
	SessionManager,
	SettingsManager,
} from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { parentMessageSink, resetParentDeliveryForTest } from "../../src/runtime/parent-delivery.ts";
import { deliverCompletedSubagentResult } from "../../src/runtime/result-router.ts";
import { resetRuntimeStateForTest } from "../../src/runtime/state.ts";
import { watchEscapeForSteers } from "../../src/runtime/steer-survives-escape.ts";
import type { CompletedSubagentResult } from "../../src/types.ts";

/**
 * A child's final report reaches a parent that is mid-run as a queued steer.
 * In Pi's TUI, Escape while the parent streams clears every queued message and
 * then aborts the run (`InteractiveMode.restoreQueuedMessagesToEditor({ abort: true })`
 * → `AgentSession.clearQueue()` → `agent.clearAllQueues()`, Pi 1.4.0). The
 * report must still land in the parent's transcript, once, after the stopped
 * run, and must not start the run the user just stopped.
 *
 * The parent here is a real `AgentSession` bound in TUI mode with an offline
 * provider; `pressEscape` does what the TUI's Escape handler does to the session.
 */

function completed(id: string): CompletedSubagentResult {
	return {
		id,
		name: id,
		task: "none",
		agent: "worker",
		mode: "background",
		status: "completed",
		deliveryState: "detached",
		parentClosePolicy: "terminate",
		async: true,
		deliveredTo: null,
		exitCode: 0,
		elapsed: 1,
		summary: `report ${id}`,
		reportContextUsage: false,
	};
}

const OFFLINE_MODEL: Model<Api> = {
	id: "offline",
	name: "Offline fixture",
	provider: "offline",
	api: "anthropic-messages",
	baseUrl: "https://invalid.example",
	reasoning: false,
	input: ["text"],
	contextWindow: 1_000_000,
	maxTokens: 1000,
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
};

const NO_USAGE: AssistantMessage["usage"] = {
	input: 0,
	output: 1,
	cacheRead: 0,
	cacheWrite: 0,
	totalTokens: 1,
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
};

function assistantMessage(content: AssistantMessage["content"], stopReason: AssistantMessage["stopReason"]) {
	const message: AssistantMessage = {
		role: "assistant",
		api: OFFLINE_MODEL.api,
		provider: OFFLINE_MODEL.provider,
		model: OFFLINE_MODEL.id,
		timestamp: Date.now(),
		stopReason,
		content,
		usage: NO_USAGE,
	};

	return message;
}

/** The `slow_tool` calls the parent's first model turns make; each runs until released (or aborted, when the tool honors aborts). */
interface SlowTool {
	/** Resolves when call `n` (from 1) started. */
	started(n: number): Promise<void>;
	/** Let call `n` return, also after an abort the tool chose to outlast. */
	release(n: number): void;
}

interface ParentHarness {
	session: AgentSession;
	/** Model requests that were answered, in order (aborted requests are not counted). */
	answered: number;
	/** Agent loops the parent started. */
	agentStarts: number;
	/** The messages of the last model request, as JSON. */
	lastRequest: string;
	slowTool: SlowTool;
	/** Deliver a child's report the way a detached child's watcher does. */
	deliver(id: string): void;
	/** Run `handler` from the parent's `agent_end`, after the run's last look at its steer queue. */
	onAgentEnd(handler: () => void): void;
	/** Run `handler` from the parent's next `agent_settled`, before pi-subagents' own handler. */
	onSettled(handler: () => void): void;
	/** Resolves when the held first reply started streaming (`holdsFirstReply`). */
	replyStarted: Promise<void>;
	/** The first `agent_before_settle` boundary (`holdsSettleBoundary`): started, and its release. */
	settleBoundary: { started: Promise<void>; release(): void };
	/** The earlier-loaded `before_agent_start` handler of run `holdsRunStart`: started, and its release. */
	runStart: { started: Promise<void>; release(): void };
	/** The first `session_before_compact` handler (`beforeCompact: "hold"`): started, and its release. */
	compaction: { started: Promise<void>; release(): void };
	/** The first `session_before_tree` handler (`beforeTree: "hold"`): started, and its release. */
	treeNavigation: { started: Promise<void>; release(): void };
}

/** A promise the test settles. */
function deferred() {
	const settlers: Array<() => void> = [];

	const promise = new Promise<void>((done) => {
		settlers.push(done);
	});

	return {
		promise,
		resolve: () => {
			for (const done of settlers) done();
		},
	};
}

/**
 * A parent session whose first `toolTurns` turns (default 1) call `slow_tool` and whose later turns answer with
 * text. With `holdsFirstReply`, the first model reply streams until the run is aborted.
 */
async function parentSession(
	t: TestContext,
	options: {
		mode: "tui" | "print";
		toolHonorsAbort: boolean;
		toolTurns?: number;
		holdsFirstReply?: boolean;
		/** Another extension's asynchronous `agent_before_settle` handler holds the first boundary until released. */
		holdsSettleBoundary?: boolean;
		/** An extension loaded before pi-subagents holds the `before_agent_start` of run n (from 1) until released. */
		holdsRunStart?: number;
		/**
		 * Another extension's `session_before_compact` and `session_before_tree` handlers: `hold` the first compaction
		 * (navigation) until released, then supply an offline summary; `cancel` it at once.
		 */
		beforeCompact?: "hold" | "cancel";
		beforeTree?: "hold" | "cancel";
		/** That extension is loaded before pi-subagents, so Pi runs its handlers first (default: after). */
		phaseHandlersFirst?: boolean;
	},
): Promise<ParentHarness> {
	resetRuntimeStateForTest(() => {});
	resetParentDeliveryForTest();
	const dir = await mkdtemp(join(tmpdir(), "pi-steer-survives-escape-"));
	t.after(() => rm(dir, { recursive: true, force: true }));
	t.mock.method(globalThis, "fetch", () => {
		throw new Error("Network forbidden in steer-survives-escape tests");
	});

	const settings = SettingsManager.inMemory({
		cacheWarming: "off",
		// Automatic compaction off; a manual one keeps only the newest entries, so a short session has history to summarize.
		compaction: { enabled: false, keepRecentTokens: 1 },
		retry: { enabled: false },
		defaultTools: [],
	});

	const toolTurns = options.toolTurns ?? 1;
	const calls: Array<{ started: ReturnType<typeof deferred>; released: ReturnType<typeof deferred> }> = [];
	const call = (n: number) => (calls[n - 1] ??= { started: deferred(), released: deferred() });
	let executed = 0;
	let api: ExtensionAPI | undefined;
	let requests = 0;
	let atAgentEnd: (() => void) | undefined;
	let atSettled: (() => void) | undefined;
	const replyStarted = deferred();
	const boundaryStarted = deferred();
	const boundaryReleased = deferred();
	let boundaryHeld = false;
	const runStartStarted = deferred();
	const runStartReleased = deferred();
	let runStarts = 0;
	const compactionStarted = deferred();
	const compactionReleased = deferred();
	let compactionHeld = false;
	const treeStarted = deferred();
	const treeReleased = deferred();
	let treeHeld = false;

	const harness = {
		answered: 0,
		agentStarts: 0,
		lastRequest: "",
		slowTool: { started: (n: number) => call(n).started.promise, release: (n: number) => call(n).released.resolve() },
		replyStarted: replyStarted.promise,
		settleBoundary: { started: boundaryStarted.promise, release: boundaryReleased.resolve },
		runStart: { started: runStartStarted.promise, release: runStartReleased.resolve },
		compaction: { started: compactionStarted.promise, release: compactionReleased.resolve },
		treeNavigation: { started: treeStarted.promise, release: treeReleased.resolve },
	};

	const loader = new DefaultResourceLoader({
		cwd: dir,
		agentDir: dir,
		settingsManager: settings,
		noExtensions: true,
		noSkills: true,
		noPromptTemplates: true,
		noThemes: true,
		noContextFiles: true,
		systemPrompt: "Offline steer-survives-escape test.",
		extensionFactories: [
			(pi) => {
				api = pi;
				// Another extension's `agent_settled` handler, which Pi runs before pi-subagents' own.
				pi.on("agent_settled", () => {
					atSettled?.();
					atSettled = undefined;
				});
				// Another extension's `before_agent_start` handler, which Pi runs before pi-subagents' own.
				pi.on("before_agent_start", async () => {
					if (++runStarts !== options.holdsRunStart) return undefined;
					runStartStarted.resolve();
					await runStartReleased.promise;

					return undefined;
				});

				const registerPhaseHandlers = () => {
					pi.on("session_before_compact", async (event) => {
						if (options.beforeCompact === "cancel") return { cancel: true };

						if (options.beforeCompact !== "hold" || compactionHeld) return undefined;
						compactionHeld = true;
						compactionStarted.resolve();
						await compactionReleased.promise;
						const { firstKeptEntryId, tokensBefore } = event.preparation;

						return { compaction: { summary: "Offline summary.", firstKeptEntryId, tokensBefore } };
					});
					pi.on("session_before_tree", async () => {
						if (options.beforeTree === "cancel") return { cancel: true };

						if (options.beforeTree !== "hold" || treeHeld) return undefined;
						treeHeld = true;
						treeStarted.resolve();
						await treeReleased.promise;

						return { summary: { summary: "Offline branch summary." } };
					});
				};

				if (options.phaseHandlersFirst) registerPhaseHandlers();
				// What pi-subagents registers at load.
				watchEscapeForSteers(pi);

				if (!options.phaseHandlersFirst) registerPhaseHandlers();
				pi.on("agent_start", () => {
					harness.agentStarts++;
				});
				pi.on("agent_before_settle", async () => {
					if (!options.holdsSettleBoundary || boundaryHeld) return undefined;
					boundaryHeld = true;
					boundaryStarted.resolve();
					await boundaryReleased.promise;

					return undefined;
				});
				pi.on("agent_end", () => {
					atAgentEnd?.();
					atAgentEnd = undefined;
				});
				pi.registerTool({
					name: "slow_tool",
					label: "Slow",
					description: "Offline tool that runs until the test releases it",
					parameters: Type.Object({}),
					async execute(_id, _params, signal) {
						const { started, released } = call(++executed);
						started.resolve();

						if (options.toolHonorsAbort) signal?.addEventListener("abort", released.resolve, { once: true });
						await released.promise;

						return { content: [{ type: "text", text: "slow done" }], details: {} };
					},
				});
				pi.registerProvider("offline", {
					api: OFFLINE_MODEL.api,
					baseUrl: OFFLINE_MODEL.baseUrl,
					apiKey: "offline-key",
					models: [OFFLINE_MODEL],
					streamSimple(_model, context, streamOptions) {
						const stream = new AssistantMessageEventStream();
						requests++;
						harness.lastRequest = JSON.stringify(context.messages);
						const callsTool = requests <= toolTurns;
						const signal = streamOptions?.signal;

						const endAborted = () => {
							const aborted = assistantMessage([], "aborted");
							stream.push({ type: "error", reason: "aborted", error: aborted });
							stream.end(aborted);
						};

						if (options.holdsFirstReply && requests === 1) {
							assert.ok(signal, "Pi passes the run's abort signal to the provider");
							replyStarted.resolve();
							signal.addEventListener("abort", endAborted, { once: true });

							return stream;
						}

						queueMicrotask(() => {
							if (signal?.aborted) {
								endAborted();

								return;
							}

							harness.answered++;

							const message = callsTool
								? assistantMessage(
										[{ type: "toolCall", id: `call-${requests}`, name: "slow_tool", arguments: {} }],
										"toolUse",
									)
								: assistantMessage([{ type: "text", text: "read it" }], "stop");

							stream.push({ type: "done", reason: callsTool ? "toolUse" : "stop", message });
							stream.end(message);
						});

						return stream;
					},
				});
			},
		],
	});

	await loader.reload();

	const runtime = await ModelRuntime.create({
		authPath: join(dir, "auth.json"),
		modelsPath: null,
		modelsStorePath: join(dir, "models-store.json"),
		allowModelNetwork: false,
		refreshOnCreate: false,
	});

	const { session } = await createAgentSession({
		cwd: dir,
		agentDir: dir,
		modelRuntime: runtime,
		model: OFFLINE_MODEL,
		thinkingLevel: "off",
		tools: ["slow_tool"],
		resourceLoader: loader,
		sessionManager: SessionManager.inMemory(dir),
		settingsManager: settings,
	});

	t.after(() => {
		session.dispose();
		resetRuntimeStateForTest(() => {});
		resetParentDeliveryForTest();
	});
	await session.bindExtensions({ mode: options.mode });
	await session.extensionRunner?.emit({ type: "session_start", reason: "startup" });
	const pi = api;
	assert.ok(pi);

	return Object.assign(harness, {
		session,
		deliver: (id: string) => {
			deliverCompletedSubagentResult(parentMessageSink(pi), completed(id), String);
		},
		onAgentEnd: (handler: () => void) => {
			atAgentEnd = handler;
		},
		onSettled: (handler: () => void) => {
			atSettled = handler;
		},
	});
}

/** What Pi's TUI does on Escape while the agent streams: clear every queue, then abort the run. */
function pressEscape(session: AgentSession): void {
	session.clearQueue();
	void session.abort();
}

/** Let every queued immediate run, so a run a message would trigger has started and finished. */
async function settle(session: AgentSession) {
	for (let i = 0; i < 50 && session.isStreaming; i++) {
		// oxlint-disable-next-line no-await-in-loop -- settle: each immediate must drain before the next so the streaming flag is observed per turn.
		await new Promise<void>((done) => setImmediate(done));
	}

	for (let i = 0; i < 8; i++) {
		// oxlint-disable-next-line no-await-in-loop -- settle: queue drains in registration order across immediates.
		await new Promise<void>((done) => setImmediate(done));
	}
}

/** The transcript entries that carry the report of child `id`. */
function reportEntries(session: AgentSession, id: string) {
	return session.sessionManager
		.getEntries()
		.filter(
			(entry) =>
				entry.type === "custom_message" &&
				entry.customType === "subagent_result" &&
				JSON.stringify(entry.content).includes(`report ${id}`),
		);
}

/** The report entries of child `id` on the session's active branch, the part of the transcript the model reads. */
function activeReportEntries(session: AgentSession, id: string) {
	const active = new Set(session.sessionManager.getBranch());

	return reportEntries(session, id).filter((entry) => active.has(entry));
}

/** Wait up to `timeoutMs` for `condition`, which a timer-driven step makes true. */
async function until(condition: () => boolean, timeoutMs = 2000): Promise<boolean> {
	const deadline = Date.now() + timeoutMs;

	while (!condition() && Date.now() < deadline) {
		// oxlint-disable-next-line no-await-in-loop -- until: each check waits for the next timer tick.
		await new Promise<void>((done) => setTimeout(done, 5));
	}

	return condition();
}

/** Index of the last entry the aborted run wrote: its final assistant message. */
function lastAssistantIndex(session: AgentSession): number {
	return session.sessionManager
		.getEntries()
		.findLastIndex((entry) => entry.type === "message" && entry.message.role === "assistant");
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
		const h = await parentSession(t, { mode: "tui", toolHonorsAbort: true, toolTurns: 0, holdsSettleBoundary: true });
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
	const h = await parentSession(t, { mode: "tui", toolHonorsAbort: true, toolTurns: 0, holdsSettleBoundary: true });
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

/**
 * Prompt a run whose earlier-loaded `before_agent_start` handler waits (`holdsRunStart` names this run), deliver
 * the report of child `id` `order` Escape while it waits, and check that the report is recorded once after the
 * stopped run and not again by the next prompt.
 */
async function escapeWhileRunStarts(h: ParentHarness, id: string, order: "before" | "after") {
	const startsBefore = h.agentStarts;
	const answeredBefore = h.answered;
	const run = h.session.prompt("Work.");
	await h.runStart.started;

	if (order === "before") {
		h.deliver(id);
		// Longer than the adapter's idle poll: the busy session is checked while the report is held.
		await new Promise<void>((elapsed) => setTimeout(elapsed, 100));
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

/** The parent's first model reply, a target for tree navigation. */
function firstReplyId(session: AgentSession): string {
	const reply = session.sessionManager
		.getEntries()
		.find((entry) => entry.type === "message" && entry.message.role === "assistant");

	assert.ok(reply);

	return reply.id;
}

for (const order of ["before", "after"] as const) {
	void test(`a report that arrives ${order} Escape while an earlier extension's before_agent_start handler waits is recorded once, also after the next prompt`, async (t) => {
		const h = await parentSession(t, { mode: "tui", toolHonorsAbort: true, toolTurns: 0, holdsRunStart: 1 });

		await escapeWhileRunStarts(h, "starting", order);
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

/** Index of the report entry of child `id` on the session's active branch, or -1. */
function activeReportIndex(session: AgentSession, id: string): number {
	const [entry] = activeReportEntries(session, id);

	return entry ? session.sessionManager.getBranch().indexOf(entry) : -1;
}

/**
 * Check two reports, `held-a` and `held-b`, that were held together and released by one wake. When `escaped`, Escape
 * stopped that wake while an earlier extension's `before_agent_start` handler waited: each report is recorded once
 * after the stopped run and once after the next prompt, and the model reads both. Otherwise both reach the model,
 * each once, `held-a` first on the active branch.
 */
async function assertHeldPair(h: ParentHarness, escaped: boolean) {
	for (const id of ["held-a", "held-b"]) {
		assert.equal(reportEntries(h.session, id).length, 1, `report ${id} is in the transcript once after the wake`);
		assert.equal(activeReportEntries(h.session, id).length, 1, `report ${id} is on the active branch`);
	}

	assert.ok(
		activeReportIndex(h.session, "held-a") < activeReportIndex(h.session, "held-b"),
		"the reports keep their order on the active branch",
	);

	if (escaped) {
		await h.session.prompt("Next.");
		await settle(h.session);

		for (const id of ["held-a", "held-b"]) {
			assert.equal(reportEntries(h.session, id).length, 1, `the next run does not repeat report ${id}`);
		}
	}

	assert.ok(h.lastRequest.includes("report held-a"), "the model reads report held-a");
	assert.ok(h.lastRequest.includes("report held-b"), "the model reads report held-b");
}

for (const escaped of [true, false]) {
	void test(`two reports held during a manual compaction ${escaped ? "survive Escape during the wake they start: each recorded once, also after the next prompt" : "reach the model in order, each once, when nobody presses Escape"}`, async (t) => {
		// Runs 1 and 2 are the prompts below; run 3 is the wake, held in an earlier extension's `before_agent_start`.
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
		await h.runStart.started;
		// Longer than the adapter's idle poll: the poll sees the starting wake while a report may still be held.
		await new Promise<void>((elapsed) => setTimeout(elapsed, 100));

		if (escaped) pressEscape(h.session);
		h.runStart.release();
		assert.ok(await until(() => !h.session.isStreaming), "the wake settled");
		await settle(h.session);

		assert.equal(h.agentStarts, startsBefore + 1, "the reports started one run");

		if (escaped) assert.equal(h.answered, answeredBefore, "no model request answered after the abort");
		await assertHeldPair(h, escaped);
	});
}

for (const escaped of [true, false]) {
	void test(`two reports held between agent loops and released when the run settles ${escaped ? "survive Escape during the wake they start: each recorded once, also after the next prompt" : "reach the model in order, each once, when nobody presses Escape"}`, async (t) => {
		// Run 1 is the prompt; run 2 is the wake the settle starts, held in an earlier extension's `before_agent_start`.
		const h = await parentSession(t, {
			mode: "tui",
			toolHonorsAbort: true,
			toolTurns: 0,
			holdsSettleBoundary: true,
			holdsRunStart: 2,
		});

		// Pi runs the wakes requested during `agent_settled` before this prompt returns.
		const run = h.session.prompt("Work.");
		await h.settleBoundary.started;

		h.deliver("held-a");
		h.deliver("held-b");
		h.settleBoundary.release();
		await h.runStart.started;
		await new Promise<void>((elapsed) => setTimeout(elapsed, 100));

		if (escaped) pressEscape(h.session);
		h.runStart.release();
		await run;
		await settle(h.session);

		await assertHeldPair(h, escaped);
	});
}

/** Phases in which Pi is busy without a run, how each ends, and the runs the parent made by then. */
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
		// A cancelled navigation emits no end event.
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
		await escapeWhileRunStarts(h, "after-phase", "before");
	});
}

void test("a report held while Pi is busy without a run is recorded, without a turn, when the session shuts down", async (t) => {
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
	// Longer than the adapter's idle poll, so a hold that outlived the shutdown would have been sent by now.
	await new Promise<void>((elapsed) => setTimeout(elapsed, 100));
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
	// Print and RPC aborts do not clear Pi's queues: the steer stays queued and reaches the next run.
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
