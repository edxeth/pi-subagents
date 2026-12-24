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
import { parentMessageSink } from "../../src/messaging/parent-delivery.ts";
import { deliverCompletedSubagentResult } from "../../src/child-run/result-router.ts";
import { watchEscapeForSteers } from "../../src/messaging/steer-survives-escape.ts";
import type { CompletedSubagentResult } from "../../src/types.ts";
import { offlineEndpoint } from "./offline-endpoint.ts";
import { resetRuntimeSlots } from "./runtime-slots.ts";
import { resetSubagentState } from "./running-subagents.ts";

function completed(id: string) {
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
	} satisfies CompletedSubagentResult;
}

const OFFLINE_MODEL: Omit<Model<Api>, "baseUrl"> = {
	id: "offline",
	name: "Offline fixture",
	provider: "offline",
	api: "anthropic-messages",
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

interface SlowTool {
	started(n: number): Promise<void>;
	release(n: number): void;
}

export interface ParentHarness {
	session: AgentSession;
	answered: number;
	agentStarts: number;
	lastRequest: string;
	slowTool: SlowTool;
	deliver(id: string): void;
	reload(): Promise<void>;
	onAgentEnd(handler: () => void): void;
	onSettled(handler: () => void | Promise<void>): void;
	onLaterSettled(handler: () => void | Promise<void>): void;
	replyStarted: Promise<void>;
	settleBoundary: { started: Promise<void>; release(): void };
	runStart: { started: Promise<void>; release(): void };
	compaction: { started: Promise<void>; release(): void };
	treeNavigation: { started: Promise<void>; release(): void };
}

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

export async function parentSession(
	t: TestContext,
	options: {
		mode: "tui" | "print";
		toolHonorsAbort: boolean;
		toolTurns?: number;
		holdsFirstReply?: boolean;
		holdsSettleBoundary?: number;
		holdsRunStart?: number;
		beforeCompact?: "hold" | "cancel";
		beforeTree?: "hold" | "cancel";
		phaseHandlersFirst?: boolean;
	},
) {
	resetSubagentState();
	resetRuntimeSlots("parentDelivery");
	const dir = await mkdtemp(join(tmpdir(), "pi-steer-survives-escape-"));
	t.after(() => rm(dir, { recursive: true, force: true }));
	const endpoint = await offlineEndpoint(t, "a steer-survives-escape test");
	const offlineModel = { ...OFFLINE_MODEL, baseUrl: endpoint.baseUrl };

	const settings = SettingsManager.inMemory({
		cacheWarming: "off",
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
				pi.on("agent_settled", async () => {
					const handler = atSettled;
					atSettled = undefined;
					await handler?.();
				});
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
				watchEscapeForSteers(pi);

				if (!options.phaseHandlersFirst) registerPhaseHandlers();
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
					api: offlineModel.api,
					baseUrl: offlineModel.baseUrl,
					apiKey: "offline-key",
					models: [offlineModel],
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
		model: offlineModel,
		thinkingLevel: "off",
		tools: ["slow_tool"],
		resourceLoader: loader,
		sessionManager: SessionManager.inMemory(dir),
		settingsManager: settings,
	});

	t.after(async () => {
		await session.extensionRunner?.emit({ type: "session_shutdown", reason: "quit" });
		session.dispose();
		resetSubagentState();
		resetRuntimeSlots("parentDelivery");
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

export function pressEscape(session: AgentSession) {
	session.clearQueue();
	void session.abort();
}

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

export function activeReportEntries(session: AgentSession, id: string) {
	const active = new Set(session.sessionManager.getBranch());

	return reportEntries(session, id).filter((entry) => active.has(entry));
}

export async function until(condition: () => boolean, timeoutMs = 2000) {
	const deadline = Date.now() + timeoutMs;

	while (!condition() && Date.now() < deadline) {
		// oxlint-disable-next-line no-await-in-loop -- until: each check waits for the next timer tick.
		await new Promise<void>((done) => setTimeout(done, 5));
	}

	return condition();
}

export function lastAssistantIndex(session: AgentSession) {
	return session.sessionManager
		.getEntries()
		.findLastIndex((entry) => entry.type === "message" && entry.message.role === "assistant");
}
