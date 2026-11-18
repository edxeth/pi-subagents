// oxlint-disable-next-line import/no-unassigned-import -- side-effect-only: the test baseline (environment reset)
import "../support/index.ts";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { TestContext } from "node:test";
import { test } from "node:test";
import type { Api, AssistantMessage, Model, TranscriptContext } from "@earendil-works/pi-ai";
import { AssistantMessageEventStream } from "@earendil-works/pi-ai/utils/event-stream";
import {
	createAgentSession,
	DefaultResourceLoader,
	type ExtensionAPI,
	ModelRuntime,
	SessionManager,
	SettingsManager,
} from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { deliverCompletedSubagentResult } from "../../src/runtime/result-router.ts";
import { requestSubagentBatchStop, resetRuntimeStateForTest } from "../../src/runtime/state.ts";
import type { CompletedSubagentResult } from "../../src/types.ts";

/**
 * Real Pi delivery semantics, no model: `AgentSession.sendCustomMessage` queues a
 * `nextTurn` message until the operator's next prompt and ignores `triggerTurn`
 * for it. A completion report must instead reach the model without a human
 * message, both while the launch batch unwinds and after the parent settled.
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

async function parentSession(t: TestContext) {
	resetRuntimeStateForTest(() => {});
	const dir = await mkdtemp(join(tmpdir(), "pi-completion-handoff-"));
	t.after(() => rm(dir, { recursive: true, force: true }));
	t.mock.method(globalThis, "fetch", () => {
		throw new Error("Network forbidden in completion handoff tests");
	});

	const settings = SettingsManager.inMemory({
		cacheWarming: "off",
		compaction: { enabled: false },
		retry: { enabled: false },
		defaultTools: [],
	});

	const model: Model<Api> = {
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

	const requests: TranscriptContext[] = [];
	let api: ExtensionAPI | undefined;
	let duringLaunch: (() => void) | undefined;

	const loader = new DefaultResourceLoader({
		cwd: dir,
		agentDir: dir,
		settingsManager: settings,
		noExtensions: true,
		noSkills: true,
		noPromptTemplates: true,
		noThemes: true,
		noContextFiles: true,
		systemPrompt: "Offline completion handoff test.",
		extensionFactories: [
			(pi) => {
				api = pi;
				pi.registerTool({
					name: "mock_launch",
					label: "Launch",
					description: "Offline async launch that terminates its batch",
					parameters: Type.Object({}),
					async execute() {
						requestSubagentBatchStop();
						duringLaunch?.();

						return {
							content: [{ type: "text", text: "launched" }],
							details: {},
							terminate: true,
						};
					},
				});
				pi.registerProvider("offline", {
					api: model.api,
					baseUrl: model.baseUrl,
					apiKey: "offline-key",
					models: [model],
					streamSimple(m, context) {
						requests.push(context);
						const stream = new AssistantMessageEventStream();
						const launches = requests.length === 1;

						const message: AssistantMessage = {
							role: "assistant",
							api: m.api,
							provider: m.provider,
							model: m.id,
							timestamp: Date.now(),
							stopReason: launches ? "toolUse" : "stop",
							content: launches
								? [
										{
											type: "toolCall",
											id: "call-1",
											name: "mock_launch",
											arguments: {},
										},
									]
								: [{ type: "text", text: "read it" }],
							usage: {
								input: 0,
								output: 1,
								cacheRead: 0,
								cacheWrite: 0,
								totalTokens: 1,
								cost: {
									input: 0,
									output: 0,
									cacheRead: 0,
									cacheWrite: 0,
									total: 0,
								},
							},
						};

						queueMicrotask(() => {
							stream.push({
								type: "done",
								reason: launches ? "toolUse" : "stop",
								message,
							});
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
		model,
		thinkingLevel: "off",
		tools: ["mock_launch"],
		resourceLoader: loader,
		sessionManager: SessionManager.inMemory(dir),
		settingsManager: settings,
	});

	t.after(() => {
		session.dispose();
		resetRuntimeStateForTest(() => {});
	});
	await session.bindExtensions({ mode: "print" });
	const pi = api;
	assert.ok(pi);

	return {
		session,
		requests,
		deliver: (id: string) => deliverCompletedSubagentResult(pi, completed(id), String),
		onLaunch(handler: () => void) {
			duringLaunch = handler;
		},
	};
}

async function settle(session: { isStreaming: boolean }) {
	for (let i = 0; i < 50 && session.isStreaming; i++) {
		// oxlint-disable-next-line no-await-in-loop -- settle: each immediate must drain before the next so the streaming flag is observed per turn.
		await new Promise<void>((done) => setImmediate(done));
	}

	for (let i = 0; i < 8; i++) {
		// oxlint-disable-next-line no-await-in-loop -- settle: queue drains in registration order across immediates.
		await new Promise<void>((done) => setImmediate(done));
	}
}

function sawReport(context: TranscriptContext, id: string): boolean {
	return JSON.stringify(context.messages).includes(`report ${id}`);
}

for (const autoExit of [false, true]) {
	void test(`a report that lands while the launch batch unwinds reaches the model without a human prompt${autoExit ? " (auto-exit)" : ""}`, async (t) => {
		const saved = process.env.PI_SUBAGENT_AUTO_EXIT;

		if (autoExit) process.env.PI_SUBAGENT_AUTO_EXIT = "1";
		else delete process.env.PI_SUBAGENT_AUTO_EXIT;
		t.after(() => {
			if (saved === undefined) delete process.env.PI_SUBAGENT_AUTO_EXIT;
			else process.env.PI_SUBAGENT_AUTO_EXIT = saved;
		});
		const h = await parentSession(t);
		h.onLaunch(() => void h.deliver("during"));
		await h.session.prompt("Launch.");
		await settle(h.session);
		assert.equal(h.requests.length, 2, "the report triggered a continuation");
		assert.ok(sawReport(h.requests[1], "during"));
	});
}

void test("a report that arrives after the parent settled wakes it even if the batch-stop flag is stale", async (t) => {
	const saved = process.env.PI_SUBAGENT_AUTO_EXIT;
	delete process.env.PI_SUBAGENT_AUTO_EXIT;
	t.after(() => {
		if (saved === undefined) delete process.env.PI_SUBAGENT_AUTO_EXIT;
		else process.env.PI_SUBAGENT_AUTO_EXIT = saved;
	});
	const h = await parentSession(t);
	await h.session.prompt("Launch.");
	await settle(h.session);
	assert.equal(h.requests.length, 1);
	// The flag was set by the launch and nothing has cleared it, as for a launch
	// that ran outside an agent turn.
	requestSubagentBatchStop();
	h.deliver("after");
	await settle(h.session);
	assert.equal(h.requests.length, 2, "the report woke the settled parent");
	assert.ok(sawReport(h.requests[1], "after"));
});
