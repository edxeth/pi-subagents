import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import type { TestContext } from "node:test";
import type { Api, AssistantMessage, Model, Usage } from "@earendil-works/pi-ai";
import { AssistantMessageEventStream } from "@earendil-works/pi-ai/utils/event-stream";
import {
	type AgentToolResult,
	createAgentSession,
	type ExtensionAPI,
	DefaultResourceLoader,
	ModelRuntime,
	type SessionEntry,
	SessionManager,
	SettingsManager,
} from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { ATTENTION_ALERT_MESSAGE_TYPE } from "../../src/alerts/alert-message.ts";
import { installAttentionAlerts, type PassClock } from "../../src/alerts/attention-alerts.ts";
import { resumeParentDelivery, suspendParentDelivery } from "../../src/messaging/parent-delivery.ts";
import { trackDeliveryState } from "../../src/messaging/receiver-delivery-state.ts";
import { remainingAttentionAlerts, startObservationTask } from "../../src/observe/observation-ledger.ts";
import { writeChildStateSidecar } from "../../src/child-state/child-state-sidecar.ts";
import { afterEach, assert, createTestDir, describe, it, join } from "../support/index.ts";
import { createDeferred, type Deferred } from "../support/fixture-kit.ts";
import { childStateFixture } from "../support/observation-sessions.ts";
import { offlineEndpoint } from "../support/offline-endpoint.ts";
import { resetSubagentState, setRunningSubagent } from "../support/running-subagents.ts";

const POLL_MS = 10;

const POLLS_MS = 80;

const POLL_ROUNDS = POLLS_MS / POLL_MS;

function controlPolls() {
	let now = 0;
	const armed = new Set<{ at: number; callback: () => void }>();

	const clock: PassClock = {
		arm(callback, ms) {
			const timer = { at: now + ms, callback };
			armed.add(timer);

			return () => armed.delete(timer);
		},
	};

	const polls = async (rounds = POLL_ROUNDS) => {
		for (let round = 0; round < rounds; round += 1) {
			now += POLL_MS;

			for (const timer of armed) {
				if (timer.at > now || !armed.delete(timer)) continue;
				timer.callback();
			}

			// oxlint-disable-next-line no-await-in-loop -- each poll lets the run react before the next one
			await new Promise((resolve) => setImmediate(resolve));
		}
	};

	return { clock, polls };
}

const NO_USAGE: Usage = {
	input: 0,
	output: 0,
	cacheRead: 0,
	cacheWrite: 0,
	totalTokens: 0,
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
};

const MODEL: Omit<Model<Api>, "baseUrl"> = {
	id: "offline",
	name: "Offline fixture",
	provider: "offline",
	api: "anthropic-messages",
	reasoning: false,
	input: ["text"],
	contextWindow: 100_000,
	maxTokens: 1000,
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
};

interface ParentOptions {
	mode: "tui" | "rpc" | "print";
	holdIn: "tool" | "stream" | "nothing";
	laterResponseMs?: number;
	slowSettle?: { rounds: number; order: "before" | "after" };
	receiverStateFirst?: boolean;
}

async function parentSession(t: TestContext, options: ParentOptions = { mode: "tui", holdIn: "tool" }) {
	const endpoint = await offlineEndpoint(t, "the offline attention-alert session");
	const offlineModel = { ...MODEL, baseUrl: endpoint.baseUrl };
	const { clock, polls } = controlPolls();
	const dir = await mkdtemp(join(tmpdir(), "pi-attention-alert-test-"));
	t.after(() => rm(dir, { recursive: true, force: true }));

	const settings = SettingsManager.inMemory({
		compaction: { enabled: false, keepRecentTokens: 1 },
		retry: { enabled: false },
	});

	const manager = SessionManager.inMemory(dir);
	const errors: string[] = [];
	const contexts: string[] = [];
	let requests = 0;
	let release: (() => void) | undefined;
	const holdingStarted = new AbortController();
	const holding = new Promise<void>((resolve) => holdingStarted.signal.addEventListener("abort", () => resolve()));
	let settleGate: { entered: Deferred<void>; release: Deferred<void> } | undefined;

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
				if (options.receiverStateFirst) trackDeliveryState(pi, {});
			},
			(pi) => {
				if (options.slowSettle?.order === "before") waitAtSettle(pi, () => polls(options.slowSettle?.rounds));
				pi.on("agent_settled", async () => {
					const gate = settleGate;
					settleGate = undefined;

					if (gate) {
						gate.entered.resolve();
						await gate.release.promise;
					}
				});
			},
			(pi) => {
				pi.on("session_start", () => resumeParentDelivery(pi));
				pi.on("session_shutdown", (event) => {
					if (event.reason === "reload") suspendParentDelivery(pi);
				});
				installAttentionAlerts(pi, POLL_MS, clock);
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
				pi.registerProvider(offlineModel.provider, {
					api: offlineModel.api,
					baseUrl: offlineModel.baseUrl,
					apiKey: "offline-key",
					models: [offlineModel],
					streamSimple(model, context, streamOptions) {
						requests += 1;
						contexts.push(JSON.stringify(context.messages));
						const stream = new AssistantMessageEventStream();
						const first = requests === 1 && options.holdIn !== "nothing";

						if (first && options.holdIn === "stream") {
							const aborted: AssistantMessage = {
								role: "assistant",
								api: model.api,
								provider: model.provider,
								model: model.id,
								timestamp: Date.now(),
								stopReason: "aborted",
								content: [],
								usage: NO_USAGE,
							};

							streamOptions?.signal?.addEventListener(
								"abort",
								() => {
									stream.push({ type: "error", reason: "aborted", error: aborted });
									stream.end(aborted);
								},
								{ once: true },
							);
							queueMicrotask(() => holdingStarted.abort());

							return stream;
						}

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

						const respond = () => {
							stream.push({ type: "done", reason: first ? "toolUse" : "stop", message });
							stream.end(message);
						};

						if (first || options.laterResponseMs === undefined) queueMicrotask(respond);
						else setTimeout(respond, options.laterResponseMs);

						return stream;
					},
				});
			},
			(pi) => {
				if (options.slowSettle?.order === "after") waitAtSettle(pi, () => polls(options.slowSettle?.rounds));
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
		tools: ["hold"],
		resourceLoader: loader,
		sessionManager: manager,
		settingsManager: settings,
	});

	const bindings: Parameters<typeof session.bindExtensions>[0] = {
		mode: options.mode,
		onError: (error) => errors.push(error.error),
	};

	if (options.mode !== "print") bindings.uiContext = { ...session.extensionRunner.createContext().ui };
	await session.bindExtensions(bindings);
	t.after(async () => {
		await session.extensionRunner?.emit({ type: "session_shutdown", reason: "quit" });
		session.dispose();
		assert.deepEqual(errors, []);
	});

	return {
		session,
		holding,
		polls,
		requests: () => requests,
		context: (n: number) => contexts[n - 1] ?? "",
		release: () => release?.(),
		holdSettle() {
			const gate = { entered: createDeferred<void>(), release: createDeferred<void>() };
			settleGate = gate;

			return { entered: gate.entered.promise, release: () => gate.release.resolve() };
		},
		hasUI: () => session.extensionRunner.createContext().hasUI,
		seedHistory() {
			manager.appendMessage({ role: "user", content: "Earlier task.", timestamp: Date.now() });
			manager.appendMessage({
				role: "assistant",
				api: MODEL.api,
				provider: MODEL.provider,
				model: MODEL.id,
				timestamp: Date.now(),
				stopReason: "stop",
				content: [{ type: "text", text: "Earlier answer." }],
				usage: NO_USAGE,
			});
		},
		alertEntries: () =>
			manager
				.getEntries()
				.filter((entry) => entry.type === "custom_message" && entry.customType === ATTENTION_ALERT_MESSAGE_TYPE),
	};
}

function waitAtSettle(pi: ExtensionAPI, pollWhileWaiting: () => Promise<void>) {
	pi.on("agent_settled", () => pollWhileWaiting());
}

function failingChild(id = "c1") {
	const sessionFile = join(createTestDir(), `${id}.jsonl`);

	setRunningSubagent({
		id,
		name: `prober-${id}`,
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

function alertedChildren(entries: SessionEntry[]) {
	return entries.map((entry) =>
		entry.type === "custom_message" && entry.details instanceof Object && "id" in entry.details
			? entry.details.id
			: undefined,
	);
}

void describe("needs-attention alerts at Pi's real boundaries", () => {
	afterEach(() => resetSubagentState());

	void it("injects an alert due while the run is busy once before the run settles, and the run continues to read it", async (t) => {
		startObservationTask(undefined);
		const parent = await parentSession(t);
		const run = parent.session.prompt("Probe the children.");
		await parent.holding;
		failingChild();
		await parent.polls();
		assert.equal(parent.session.agent.hasQueuedMessages(), false, "nothing waits in Pi's clearable steer queue");
		assert.equal(parent.alertEntries().length, 0, "the alert waits for the end of the run");

		parent.release();
		await run;
		await parent.polls();

		assert.equal(parent.alertEntries().length, 1);
		assert.equal(parent.requests(), 3, "the run continued once after it would have settled");
		assert.match(parent.context(3), /prober-c1 \[c1\]/, "the continued request carries the alert");
		assert.doesNotMatch(parent.context(2), /prober-c1/, "the alert was not in the run before the settle");
		assert.equal(remainingAttentionAlerts(), 7, "the alert is charged once");
	});

	void it("injects the alerts of two children due while the run is busy once each, in order, with one continuation", async (t) => {
		startObservationTask(undefined);
		const parent = await parentSession(t);
		const run = parent.session.prompt("Probe the children.");
		await parent.holding;
		failingChild("c1");
		failingChild("c2");
		await parent.polls();
		assert.equal(parent.session.agent.hasQueuedMessages(), false);

		parent.release();
		await run;
		await parent.polls();

		assert.deepEqual(alertedChildren(parent.alertEntries()), ["c1", "c2"]);
		assert.equal(parent.requests(), 3, "one continuation reads both");
		assert.equal(remainingAttentionAlerts(), 6);
	});

	void it("wakes an idle parent: a run starts with the alert as its input", async (t) => {
		startObservationTask(undefined);
		const parent = await parentSession(t, { mode: "tui", holdIn: "nothing" });
		failingChild();
		await parent.polls();
		await parent.session.waitForIdle();

		assert.equal(parent.alertEntries().length, 1);
		assert.equal(parent.requests(), 1, "the alert started one run");
		assert.match(parent.context(1), /prober-c1 \[c1\]/);
	});

	void it("records an alert due when Escape stops a busy run at the settle, without a turn and charged once", async (t) => {
		startObservationTask(undefined);
		const parent = await parentSession(t);
		const run = parent.session.prompt("Probe the children.");
		await parent.holding;
		failingChild();
		await parent.polls();

		parent.session.clearQueue();
		await parent.session.abort();
		await run;
		await parent.polls();

		assert.equal(parent.alertEntries().length, 1, "recorded once at the settle");
		assert.equal(parent.requests(), 1, "recording it started no turn");
		assert.equal(remainingAttentionAlerts(), 7, "the alert is charged once");
	});

	void it("records an alert due after Escape stopped the run without a turn, and wakes again from the next run on", async (t) => {
		startObservationTask(undefined);
		const parent = await parentSession(t);
		const run = parent.session.prompt("Probe the children.");
		await parent.holding;
		parent.session.clearQueue();
		await parent.session.abort();
		await run;

		failingChild("c1");
		await parent.polls();
		assert.equal(parent.alertEntries().length, 1, "recorded while the parent is idle");
		assert.equal(parent.requests(), 1, "recording it started no turn");

		await parent.session.prompt("Continue.");
		failingChild("c2");
		await parent.polls();
		await parent.session.waitForIdle();
		assert.deepEqual(alertedChildren(parent.alertEntries()), ["c1", "c2"]);
		assert.equal(parent.requests(), 3, "after the next run, an alert wakes the parent again");
	});

	void it("starts no run when /reload comes while an earlier settle handler of an Escaped run waits", async (t) => {
		startObservationTask(undefined);
		const parent = await parentSession(t, { mode: "tui", holdIn: "stream" });
		const run = parent.session.prompt("Probe the children.");
		await parent.holding;
		failingChild();
		await parent.polls();

		const settle = parent.holdSettle();
		parent.session.clearQueue();
		const aborted = parent.session.abort();
		await settle.entered;
		assert.equal(parent.session.isStreaming || parent.session.isCompacting, false, "the TUI would allow the reload");
		await parent.session.reload();
		await parent.polls();
		settle.release();
		await aborted;
		await run;
		await parent.polls();

		assert.equal(parent.requests(), 1, "no model request after the Escape");
		assert.deepEqual(alertedChildren(parent.alertEntries()), ["c1"], "recorded once, without a turn");
		assert.equal(remainingAttentionAlerts(), 7, "the alert is charged once");
	});

	void it("starts no run after Escape when an earlier consumer's settle ran and an awaited settle handler sits before the alerts", async (t) => {
		startObservationTask(undefined);
		const parent = await parentSession(t, { mode: "tui", holdIn: "stream", receiverStateFirst: true });
		const run = parent.session.prompt("Probe the children.");
		await parent.holding;
		failingChild();
		await parent.polls();

		const settle = parent.holdSettle();
		parent.session.clearQueue();
		const aborted = parent.session.abort();
		await settle.entered;
		await parent.polls();
		settle.release();
		await aborted;
		await run;
		await parent.polls();

		assert.equal(parent.requests(), 1, "no model request after the Escape");
		assert.deepEqual(alertedChildren(parent.alertEntries()), ["c1"], "recorded once, without a turn");
		assert.equal(remainingAttentionAlerts(), 7, "the alert is charged once");
	});

	void it("records an alert once when Escape and then /compact stop a busy run, also after the next run", async (t) => {
		startObservationTask(undefined);
		const parent = await parentSession(t, { mode: "tui", holdIn: "tool", laterResponseMs: POLLS_MS });
		parent.seedHistory();
		const run = parent.session.prompt("Probe the children.");
		await parent.holding;
		failingChild();
		await parent.polls();

		parent.session.clearQueue();
		await parent.session.abort();
		await run;
		const compaction = await parent.session.compact();
		assert.match(compaction.summary, /^Noted\./, "the compaction ran and asked the model for its summary");
		assert.equal(parent.alertEntries().length, 1, "recorded once, before the compaction");

		await parent.session.prompt("Continue.");
		await parent.polls();
		assert.equal(parent.alertEntries().length, 1, "no second copy after the next run");
		assert.equal(remainingAttentionAlerts(), 7);
	});

	for (const order of ["before", "after"] as const) {
		void it(`records an alert once when a manual compaction stops a busy run while another extension's settle handler waits (${order} the alerts)`, async (t) => {
			startObservationTask(undefined);

			const parent = await parentSession(t, {
				mode: "tui",
				holdIn: "stream",
				laterResponseMs: POLLS_MS,
				slowSettle: { rounds: 4 * POLL_ROUNDS, order },
			});

			parent.seedHistory();
			const run = parent.session.prompt("Probe the children.");
			await parent.holding;
			failingChild();
			await parent.polls();

			await parent.session.compact();
			await run;
			assert.equal(parent.alertEntries().length, 1, "recorded once by the time the compaction ends");
			assert.equal(parent.requests(), 2, "the stopped run and the compaction summary; the alert started no turn");

			await parent.session.prompt("Continue.");
			await parent.polls();
			assert.equal(parent.alertEntries().length, 1, "no second copy after the next run");
			assert.equal(remainingAttentionAlerts(), 7);
		});
	}

	for (const mode of ["rpc", "print"] as const) {
		void it(`records an alert due when a ${mode} abort stops a busy run once at the settle, and never again`, async (t) => {
			startObservationTask(undefined);
			const parent = await parentSession(t, { mode, holdIn: "stream" });
			assert.equal(parent.hasUI(), mode === "rpc", "Pi's RPC mode has a UI; print mode has none");
			const run = parent.session.prompt("Probe the children.");
			await parent.holding;
			failingChild();
			await parent.polls();

			await parent.session.abort();
			await run;
			await parent.polls();
			assert.equal(parent.alertEntries().length, 1, "recorded at the settle");
			assert.equal(parent.requests(), 1, "recording it started no turn");

			await parent.session.prompt("Continue.");
			await parent.polls();
			assert.equal(parent.alertEntries().length, 1, "the next run shows no second copy");
			assert.equal(remainingAttentionAlerts(), 7, "the alert is charged once");
		});
	}

	void it("records an alert once when Escape stops the model's open response, also after the next run", async (t) => {
		startObservationTask(undefined);
		const parent = await parentSession(t, { mode: "tui", holdIn: "stream" });
		assert.equal(parent.hasUI(), true);
		const run = parent.session.prompt("Probe the children.");
		await parent.holding;
		failingChild();
		await parent.polls();

		parent.session.clearQueue();
		await parent.session.abort();
		await run;
		await parent.polls();
		assert.equal(parent.alertEntries().length, 1, "recorded at the settle");
		assert.equal(parent.requests(), 1, "recording it started no turn");

		await parent.session.prompt("Continue.");
		await parent.polls();
		assert.equal(parent.alertEntries().length, 1, "no second copy after the next run");
		assert.equal(remainingAttentionAlerts(), 7);
	});
});
