import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { TestContext } from "node:test";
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
 * The parent session of `src/runtime/test/steer-survives-escape.test.ts`: a real Pi
 * `AgentSession` with an offline provider and pi-subagents' Escape adapter
 * (`watchEscapeForSteers`), bound in TUI or print mode, plus fixture extensions
 * that hold a tool call, a model reply, a run start, a settle boundary, a manual
 * compaction or a tree navigation until the test releases it. `pressEscape`
 * does what the TUI's Escape handler does to the session.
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

export interface ParentHarness {
	session: AgentSession;
	/** Model requests that were answered, in order (aborted requests are not counted). */
	answered: number;
	/** Agent loops the parent started. */
	agentStarts: number;
	/** The messages of the last model request, as JSON. */
	lastRequest: string;
	slowTool: SlowTool;
	/** Deliver a child's report the way a detached child's watcher does, through the current runtime's API. */
	deliver(id: string): void;
	/** Reload the parent's extensions as `/reload` does: a new pi-subagents runtime takes over the same session. */
	reload(): Promise<void>;
	/** Run `handler` from the parent's `agent_end`, after the run's last look at its steer queue. */
	onAgentEnd(handler: () => void): void;
	/** Run `handler` from the parent's next `agent_settled`, before pi-subagents' own handler, which waits for it. */
	onSettled(handler: () => void | Promise<void>): void;
	/** Run `handler` from the parent's next `agent_settled`, after pi-subagents' own handler; Pi waits for it. */
	onLaterSettled(handler: () => void | Promise<void>): void;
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
export async function parentSession(
	t: TestContext,
	options: {
		mode: "tui" | "print";
		toolHonorsAbort: boolean;
		toolTurns?: number;
		holdsFirstReply?: boolean;
		/** Another extension's asynchronous `agent_before_settle` handler holds the first boundary of run n (from 1) until released. */
		holdsSettleBoundary?: number;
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
	let atSettled: (() => void | Promise<void>) | undefined;
	let atLaterSettled: (() => void | Promise<void>) | undefined;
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
				pi.on("agent_settled", async () => {
					const handler = atSettled;
					atSettled = undefined;
					await handler?.();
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
				// Another extension's `agent_settled` handler, which Pi runs after pi-subagents' own.
				pi.on("agent_settled", async () => {
					const handler = atLaterSettled;
					atLaterSettled = undefined;
					await handler?.();
				});
				pi.on("agent_start", () => {
					harness.agentStarts++;
				});
				pi.on("agent_before_settle", async () => {
					if (runStarts !== options.holdsSettleBoundary || boundaryHeld) return undefined;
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

	t.after(async () => {
		// As Pi does on quit: pi-subagents stops its idle poll before the session goes stale.
		await session.extensionRunner?.emit({ type: "session_shutdown", reason: "quit" });
		session.dispose();
		resetRuntimeStateForTest(() => {});
		resetParentDeliveryForTest();
	});
	await session.bindExtensions({ mode: options.mode });
	await session.extensionRunner?.emit({ type: "session_start", reason: "startup" });
	assert.ok(api);

	return Object.assign(harness, {
		session,
		deliver: (id: string) => {
			assert.ok(api);
			deliverCompletedSubagentResult(parentMessageSink(api), completed(id), String);
		},
		reload: async () => {
			await session.reload();
			// The TUI binds a UI context, so Pi emits this itself on `/reload`; this harness binds only the mode.
			await session.extensionRunner?.emit({ type: "session_start", reason: "reload" });
		},
		onAgentEnd: (handler: () => void) => {
			atAgentEnd = handler;
		},
		onSettled: (handler: () => void | Promise<void>) => {
			atSettled = handler;
		},
		onLaterSettled: (handler: () => void | Promise<void>) => {
			atLaterSettled = handler;
		},
	});
}

/** What Pi's TUI does on Escape while the agent streams: clear every queue, then abort the run. */
export function pressEscape(session: AgentSession): void {
	session.clearQueue();
	void session.abort();
}

/** Let every queued immediate run, so a run a message would trigger has started and finished. */
export async function settle(session: AgentSession) {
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
export function reportEntries(session: AgentSession, id: string) {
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
export function activeReportEntries(session: AgentSession, id: string) {
	const active = new Set(session.sessionManager.getBranch());

	return reportEntries(session, id).filter((entry) => active.has(entry));
}

/** Wait up to `timeoutMs` for `condition`, which a timer-driven step makes true. */
export async function until(condition: () => boolean, timeoutMs = 2000): Promise<boolean> {
	const deadline = Date.now() + timeoutMs;

	while (!condition() && Date.now() < deadline) {
		// oxlint-disable-next-line no-await-in-loop -- until: each check waits for the next timer tick.
		await new Promise<void>((done) => setTimeout(done, 5));
	}

	return condition();
}

/** Index of the last entry the aborted run wrote: its final assistant message. */
export function lastAssistantIndex(session: AgentSession): number {
	return session.sessionManager
		.getEntries()
		.findLastIndex((entry) => entry.type === "message" && entry.message.role === "assistant");
}
