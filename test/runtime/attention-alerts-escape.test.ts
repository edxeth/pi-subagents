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
import { ATTENTION_ALERT_MESSAGE_TYPE, installAttentionAlerts } from "../../src/runtime/attention-alerts.ts";
import { resumeParentDelivery, suspendParentDelivery } from "../../src/runtime/parent-delivery.ts";
import { trackDeliveryState } from "../../src/runtime/receiver-delivery-state.ts";
import { remainingAttentionAlerts, startObservationTask } from "../../src/runtime/observation-ledger.ts";
import { writeChildStateSidecar } from "../../src/session/child-state-sidecar.ts";
import { afterEach, assert, createTestDir, describe, it, join, sleep } from "../support/index.ts";
import { resetSubagentStateForTest, setRunningSubagentForTest } from "../support/project.ts";
import { createDeferred, type Deferred } from "../support/fixture-kit.ts";
import { childStateFixture } from "../support/observation-sessions.ts";

/**
 * The alert path at Pi's real boundaries: a real `AgentSession` whose run is
 * held open (by a tool call, or by the model's open response) while a child
 * gets stuck. Escape in Pi's interactive mode clears the steer queue
 * (`clearQueue()`) and then aborts the run; an RPC or print-mode abort and a
 * manual compaction abort without clearing it. An alert is never put in that
 * queue: a busy parent gets it injected before its run settles, an aborted
 * run records it at the settle, and an idle parent gets it as the input of a
 * new run. So every abort leaves exactly one recorded alert.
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

interface ParentOptions {
	/** The mode the session's extensions are bound in; `rpc` comes with a UI, like Pi's RPC mode. */
	mode: "tui" | "rpc" | "print";
	/**
	 * What holds the first run open: `tool`, the model calls `hold`, which runs
	 * until released or aborted; `stream`, the model's first response stays
	 * open until the run is aborted.
	 */
	holdIn: "tool" | "stream" | "nothing";
	/** How long every response after the first takes; a compaction summary is one. */
	laterResponseMs?: number;
	/**
	 * Another extension's `agent_settled` handler that waits this long, loaded
	 * `before` or `after` the alerts: Pi awaits every settle handler in load
	 * order before a manual compaction starts.
	 */
	slowSettle?: { ms: number; order: "before" | "after" };
	/**
	 * Load the message receiver's delivery state (`trackDeliveryState`) in an
	 * extension before the gated settle handler (`holdSettle`), which comes
	 * before the alerts: two production consumers of the run state in one session.
	 */
	receiverStateFirst?: boolean;
}

/** A parent session whose first run stays open until released or aborted; later requests answer "Noted.". */
async function parentSession(t: TestContext, options: ParentOptions = { mode: "tui", holdIn: "tool" }) {
	t.mock.method(globalThis, "fetch", () => {
		throw new Error("Network forbidden in the attention-alert session tests");
	});
	const dir = await mkdtemp(join(tmpdir(), "pi-attention-alert-test-"));
	t.after(() => rm(dir, { recursive: true, force: true }));

	// No automatic compaction; a manual one keeps only the newest entry, so even this short session has something to summarize.
	const settings = SettingsManager.inMemory({
		compaction: { enabled: false, keepRecentTokens: 1 },
		retry: { enabled: false },
	});

	const manager = SessionManager.inMemory(dir);
	const errors: string[] = [];
	/** The model context of every request, in order. */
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
				if (options.slowSettle?.order === "before") waitAtSettle(pi, options.slowSettle.ms);
				// Another extension's settle handler that waits for the test once `holdSettle` arms it.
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
				// The main extension's reload wiring (`src/subagents.ts` session_start, `keepSubagentsAcrossReload`):
				// what the replaced runtime sends goes to its successor.
				pi.on("session_start", () => resumeParentDelivery(pi));
				pi.on("session_shutdown", (event) => {
					if (event.reason === "reload") suspendParentDelivery(pi);
				});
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
				if (options.slowSettle?.order === "after") waitAtSettle(pi, options.slowSettle.ms);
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

	const bindings: Parameters<typeof session.bindExtensions>[0] = {
		mode: options.mode,
		onError: (error) => errors.push(error.error),
	};

	// Pi's TUI and RPC modes bind a UI; print mode binds none.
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
		requests: () => requests,
		/** The model context of request `n` (1-based), as JSON. */
		context: (n: number) => contexts[n - 1] ?? "",
		release: () => release?.(),
		/** Hold the next `agent_settled` in an extension loaded before the alerts until the returned release is called. */
		holdSettle() {
			const gate = { entered: createDeferred<void>(), release: createDeferred<void>() };
			settleGate = gate;

			return { entered: gate.entered.promise, release: () => gate.release.resolve() };
		},
		hasUI: () => session.extensionRunner.createContext().hasUI,
		/** An earlier finished exchange, so a manual compaction has something to summarize. */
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

/** An `agent_settled` handler of another extension that waits `ms` before it returns. */
function waitAtSettle(pi: ExtensionAPI, ms: number): void {
	pi.on("agent_settled", () => sleep(ms));
}

/** A running direct child whose state file shows the same call failing 4 times in a row. */
function failingChild(id = "c1"): void {
	const sessionFile = join(createTestDir(), `${id}.jsonl`);

	setRunningSubagentForTest({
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

/** The child ids of the recorded alerts, in session order. */
function alertedChildren(entries: SessionEntry[]): unknown[] {
	return entries.map((entry) =>
		entry.type === "custom_message" && entry.details instanceof Object && "id" in entry.details
			? entry.details.id
			: undefined,
	);
}

void describe("needs-attention alerts at Pi's real boundaries", () => {
	afterEach(() => resetSubagentStateForTest());

	void it("injects an alert due while the run is busy once before the run settles, and the run continues to read it", async (t) => {
		startObservationTask(undefined);
		const parent = await parentSession(t);
		const run = parent.session.prompt("Probe the children.");
		await parent.holding;
		failingChild();
		await sleep(POLLS_MS);
		assert.equal(parent.session.agent.hasQueuedMessages(), false, "nothing waits in Pi's clearable steer queue");
		assert.equal(parent.alertEntries().length, 0, "the alert waits for the end of the run");

		parent.release();
		await run;
		await sleep(POLLS_MS);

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
		await sleep(POLLS_MS);
		assert.equal(parent.session.agent.hasQueuedMessages(), false);

		parent.release();
		await run;
		await sleep(POLLS_MS);

		assert.deepEqual(alertedChildren(parent.alertEntries()), ["c1", "c2"]);
		assert.equal(parent.requests(), 3, "one continuation reads both");
		assert.equal(remainingAttentionAlerts(), 6);
	});

	void it("wakes an idle parent: a run starts with the alert as its input", async (t) => {
		startObservationTask(undefined);
		const parent = await parentSession(t, { mode: "tui", holdIn: "nothing" });
		failingChild();
		await sleep(POLLS_MS);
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
		await sleep(POLLS_MS);

		// Escape in Pi's interactive mode: clear the queued messages, then abort the run.
		parent.session.clearQueue();
		await parent.session.abort();
		await run;
		await sleep(POLLS_MS);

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
		await sleep(POLLS_MS);
		assert.equal(parent.alertEntries().length, 1, "recorded while the parent is idle");
		assert.equal(parent.requests(), 1, "recording it started no turn");

		await parent.session.prompt("Continue.");
		failingChild("c2");
		await sleep(POLLS_MS);
		await parent.session.waitForIdle();
		assert.deepEqual(alertedChildren(parent.alertEntries()), ["c1", "c2"]);
		assert.equal(parent.requests(), 3, "after the next run, an alert wakes the parent again");
	});

	// Pi reports idle before it awaits the settle handlers, so a reload is allowed while an earlier extension's
	// handler of the Escaped run waits; the reloaded runtime must not take that interval for an idle parent.
	void it("starts no run when /reload comes while an earlier settle handler of an Escaped run waits", async (t) => {
		startObservationTask(undefined);
		const parent = await parentSession(t, { mode: "tui", holdIn: "stream" });
		const run = parent.session.prompt("Probe the children.");
		await parent.holding;
		failingChild();
		await sleep(POLLS_MS);

		const settle = parent.holdSettle();
		parent.session.clearQueue();
		const aborted = parent.session.abort();
		await settle.entered;
		// The TUI refuses `/reload` only while Pi streams or compacts (interactive-mode.js, the reload command).
		assert.equal(parent.session.isStreaming || parent.session.isCompacting, false, "the TUI would allow the reload");
		await parent.session.reload();
		await sleep(POLLS_MS);
		settle.release();
		await aborted;
		await run;
		await sleep(POLLS_MS);

		assert.equal(parent.requests(), 1, "no model request after the Escape");
		assert.deepEqual(alertedChildren(parent.alertEntries()), ["c1"], "recorded once, without a turn");
		assert.equal(remainingAttentionAlerts(), 7, "the alert is charged once");
	});

	// Each consumer of the run state keeps its own gate: the receiver reaching the settle first must not
	// release the alerts before they have seen the abort, while another extension's settle handler waits.
	void it("starts no run after Escape when an earlier consumer's settle ran and an awaited settle handler sits before the alerts", async (t) => {
		startObservationTask(undefined);
		const parent = await parentSession(t, { mode: "tui", holdIn: "stream", receiverStateFirst: true });
		const run = parent.session.prompt("Probe the children.");
		await parent.holding;
		failingChild();
		await sleep(POLLS_MS);

		const settle = parent.holdSettle();
		parent.session.clearQueue();
		const aborted = parent.session.abort();
		await settle.entered;
		await sleep(POLLS_MS);
		settle.release();
		await aborted;
		await run;
		await sleep(POLLS_MS);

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
		await sleep(POLLS_MS);

		parent.session.clearQueue();
		await parent.session.abort();
		await run;
		const compaction = await parent.session.compact();
		assert.match(compaction.summary, /^Noted\./, "the compaction ran and asked the model for its summary");
		assert.equal(parent.alertEntries().length, 1, "recorded once, before the compaction");

		await parent.session.prompt("Continue.");
		await sleep(POLLS_MS);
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
				slowSettle: { ms: 4 * POLLS_MS, order },
			});

			parent.seedHistory();
			const run = parent.session.prompt("Probe the children.");
			await parent.holding;
			failingChild();
			await sleep(POLLS_MS);

			// `/compact` typed while the model streams: Pi aborts the run without clearing the queue.
			await parent.session.compact();
			await run;
			assert.equal(parent.alertEntries().length, 1, "recorded once by the time the compaction ends");
			assert.equal(parent.requests(), 2, "the stopped run and the compaction summary; the alert started no turn");

			await parent.session.prompt("Continue.");
			await sleep(POLLS_MS);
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
			await sleep(POLLS_MS);

			// An RPC `abort` command, or an extension's `ctx.abort()` without a TUI: no queue clear.
			await parent.session.abort();
			await run;
			await sleep(POLLS_MS);
			assert.equal(parent.alertEntries().length, 1, "recorded at the settle");
			assert.equal(parent.requests(), 1, "recording it started no turn");

			await parent.session.prompt("Continue.");
			await sleep(POLLS_MS);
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
		await sleep(POLLS_MS);

		parent.session.clearQueue();
		await parent.session.abort();
		await run;
		await sleep(POLLS_MS);
		assert.equal(parent.alertEntries().length, 1, "recorded at the settle");
		assert.equal(parent.requests(), 1, "recording it started no turn");

		await parent.session.prompt("Continue.");
		await sleep(POLLS_MS);
		assert.equal(parent.alertEntries().length, 1, "no second copy after the next run");
		assert.equal(remainingAttentionAlerts(), 7);
	});
});
