import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import type { TestContext } from "node:test";
import type { Api, AssistantMessage, Model, Usage } from "@earendil-works/pi-ai";
import { AssistantMessageEventStream } from "@earendil-works/pi-ai/utils/event-stream";
import {
	type AgentToolResult,
	createAgentSession,
	DefaultResourceLoader,
	ModelRuntime,
	SessionManager,
	SettingsManager,
} from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { ATTENTION_ALERT_MESSAGE_TYPE, installAttentionAlerts } from "../../src/runtime/attention-alerts.ts";
import { remainingAttentionAlerts, startObservationTask } from "../../src/runtime/observation-ledger.ts";
import { writeChildStateSidecar } from "../../src/session/child-state-sidecar.ts";
import {
	afterEach,
	assert,
	createTestDir,
	describe,
	it,
	join,
	resetSubagentStateForTest,
	setRunningSubagentForTest,
	sleep,
} from "../support/index.ts";
import { childStateFixture } from "../support/observation-sessions.ts";

/**
 * The alert path at Pi's real queue boundary: a real `AgentSession` whose
 * model calls a tool that holds the run open, so the alert arrives as a
 * queued steer. Escape in Pi's interactive mode clears that queue
 * (`clearQueue()`) and then aborts the run; the steer is never recorded.
 */

const POLL_MS = 10;

/** Long enough for several alert polls. */
const POLLS_MS = 80;

const NO_USAGE: Usage = {
	input: 0,
	output: 0,
	cacheRead: 0,
	cacheWrite: 0,
	totalTokens: 0,
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
};

const MODEL: Model<Api> = {
	id: "offline",
	name: "Offline fixture",
	provider: "offline",
	api: "anthropic-messages",
	baseUrl: "https://invalid.example",
	reasoning: false,
	input: ["text"],
	contextWindow: 100_000,
	maxTokens: 1000,
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
};

/** A parent session whose first model request calls `hold`, which runs until released or aborted. */
async function parentSession(t: TestContext) {
	t.mock.method(globalThis, "fetch", () => {
		throw new Error("Network forbidden in the attention-alert session tests");
	});
	const dir = await mkdtemp(join(tmpdir(), "pi-attention-alert-test-"));
	t.after(() => rm(dir, { recursive: true, force: true }));
	const settings = SettingsManager.inMemory({ compaction: { enabled: false }, retry: { enabled: false } });
	const manager = SessionManager.inMemory(dir);
	const errors: string[] = [];
	let requests = 0;
	let release: (() => void) | undefined;
	const holdingStarted = new AbortController();
	const holding = new Promise<void>((resolve) => holdingStarted.signal.addEventListener("abort", () => resolve()));

	const loader = new DefaultResourceLoader({
		cwd: dir,
		agentDir: dir,
		settingsManager: settings,
		noExtensions: true,
		noSkills: true,
		noPromptTemplates: true,
		noThemes: true,
		noContextFiles: true,
		systemPrompt: "Offline attention-alert test.",
		extensionFactories: [
			(pi) => {
				installAttentionAlerts(pi, POLL_MS);
				pi.registerTool({
					name: "hold",
					label: "Hold",
					description: "Runs until the test releases it or the run is aborted",
					parameters: Type.Object({}),
					execute: (_id, _params, signal) =>
						new Promise<AgentToolResult<unknown>>((resolve) => {
							const done = () => resolve({ content: [{ type: "text", text: "held" }], details: {} });
							release = done;
							signal?.addEventListener("abort", done, { once: true });
							holdingStarted.abort();
						}),
				});
				pi.registerProvider(MODEL.provider, {
					api: MODEL.api,
					baseUrl: MODEL.baseUrl,
					apiKey: "offline-key",
					models: [MODEL],
					streamSimple(model) {
						requests += 1;
						const stream = new AssistantMessageEventStream();
						const first = requests === 1;

						const message: AssistantMessage = {
							role: "assistant",
							api: model.api,
							provider: model.provider,
							model: model.id,
							timestamp: Date.now(),
							stopReason: first ? "toolUse" : "stop",
							content: first
								? [{ type: "toolCall", id: "call-1", name: "hold", arguments: {} }]
								: [{ type: "text", text: "Noted." }],
							usage: NO_USAGE,
						};

						queueMicrotask(() => {
							stream.push({ type: "done", reason: first ? "toolUse" : "stop", message });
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
		model: MODEL,
		thinkingLevel: "off",
		tools: ["hold"],
		resourceLoader: loader,
		sessionManager: manager,
		settingsManager: settings,
	});

	await session.bindExtensions({ mode: "tui", onError: (error) => errors.push(error.error) });
	t.after(async () => {
		await session.extensionRunner?.emit({ type: "session_shutdown", reason: "quit" });
		session.dispose();
		assert.deepEqual(errors, []);
	});

	return {
		session,
		holding,
		requests: () => requests,
		release: () => release?.(),
		alertEntries: () =>
			manager
				.getEntries()
				.filter((entry) => entry.type === "custom_message" && entry.customType === ATTENTION_ALERT_MESSAGE_TYPE),
	};
}

/** A running direct child whose state file shows the same call failing 4 times in a row. */
function failingChild(): void {
	const sessionFile = join(createTestDir(), "child.jsonl");

	setRunningSubagentForTest({
		id: "c1",
		name: "prober",
		task: "Probe the database",
		agent: "worker",
		mode: "background",
		executionState: "running",
		deliveryState: "detached",
		parentClosePolicy: "terminate",
		async: true,
		startTime: Date.now() - 60_000,
		sessionFile,
	});
	writeChildStateSidecar(
		sessionFile,
		childStateFixture({
			updatedAt: Date.now(),
			callStreak: { kind: "same-failure", name: "flaky_probe", args: '{"target":"db"}', count: 4 },
		}),
	);
}

void describe("needs-attention alerts at Pi's queue boundary", () => {
	afterEach(() => resetSubagentStateForTest());

	void it("records an alert that Escape cleared from the queue after the run settles, without a turn and charged once", async (t) => {
		startObservationTask(undefined);
		const parent = await parentSession(t);
		const run = parent.session.prompt("Probe the children.");
		await parent.holding;
		failingChild();
		await sleep(POLLS_MS);
		assert.equal(parent.alertEntries().length, 0, "the alert waits in the queue as a steer");

		// Escape in Pi's interactive mode: clear the queued messages, then abort the run.
		parent.session.clearQueue();
		await parent.session.abort();
		await run;
		await sleep(POLLS_MS);

		assert.equal(parent.alertEntries().length, 1, "the cleared alert is recorded once after the settle");
		assert.equal(parent.requests(), 1, "recording it started no turn");
		assert.equal(remainingAttentionAlerts(), 7, "the alert is charged once");
	});

	void it("records a consumed alert once and never shows it again after the run settles", async (t) => {
		startObservationTask(undefined);
		const parent = await parentSession(t);
		const run = parent.session.prompt("Probe the children.");
		await parent.holding;
		failingChild();
		await sleep(POLLS_MS);
		parent.release();
		await run;
		await sleep(POLLS_MS);

		assert.equal(parent.requests(), 2, "the steer reached the model in the same run");
		assert.equal(parent.alertEntries().length, 1);
		assert.equal(remainingAttentionAlerts(), 7);
	});
});
