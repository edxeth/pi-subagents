import assert from "node:assert/strict";
import { test } from "node:test";
import type { Api, Model } from "@earendil-works/pi-ai";
import type { ExtensionEvent } from "@earendil-works/pi-coding-agent";
import { cacheWarmingSession } from "../../../test/support/cache-warming-session.ts";
// oxlint-disable-next-line import/no-unassigned-import -- side-effect-only: the test baseline (environment reset)
import "../../../test/support/index.ts";
import { extensionContext } from "../../../test/support/extension-context.ts";
import { ExtensionRecorder } from "../../../test/support/extension-recorder.ts";
import { DelegatedCacheWarmer, type DelegatedWarmRequest } from "../delegated-cache-warmer.ts";
import { registerCacheWarmingLifecycle } from "../cache-warming-lifecycle.ts";

const lifecycleModel: Model<Api> = {
	id: "offline",
	name: "Offline fixture",
	provider: "offline",
	api: "anthropic-messages",
	baseUrl: "https://invalid.example",
	reasoning: false,
	input: ["text"],
	contextWindow: 1_000_000,
	maxTokens: 1000,
	promptCache: { short: 300 },
	cost: { input: 5, output: 25, cacheRead: 0.5, cacheWrite: 6.25 },
};

/** Records what the lifecycle hands over; scheduler behavior is tested on the warmer seam. */
class RecordingWarmer extends DelegatedCacheWarmer {
	readonly started: DelegatedWarmRequest[] = [];

	constructor() {
		super({
			getMode: () => "off",
			isIdle: () => true,
			work: { delegatedRunningCount: 0, subscribeRunning: () => () => {} },
		});
	}

	override start(request: DelegatedWarmRequest): void {
		this.started.push(request);
	}

	override cancel(): void {}
}

/** An already-valid capture that is not yet priced; the scheduler is not under test here. */
function stubRequest(): DelegatedWarmRequest {
	return {
		captureId: Symbol("captured parent request"),
		startedAt: 0,
		cacheWrittenAt: 0,
		plan: { kind: "ineligible", reason: "unsupported-replay" },
		isCurrent: () => true,
		decide: async () => "warm",
		replay: async () => {
			throw new Error("never dispatched by this stub");
		},
		recordUsage: () => {},
	};
}

void test("SDK settlement with a reconstructed roster warms without another parent turn or tool execution", async (t) => {
	const h = await cacheWarmingSession(t);
	assert.equal(h.settings.getCacheWarmingMode(), "streaming");
	assert.equal(h.session.isIdle, true);
	assert.equal(h.calls.length, 1);
	await h.runtime.setRuntimeApiKey("offline", "fresh-offline-key");
	await h.tick(269_000);
	assert.equal(h.calls.length, 1);
	await h.tick(1000);
	assert.equal(h.calls.length, 2);
	assert.equal(h.calls[1].options.apiKey, "fresh-offline-key");
	assert.deepEqual(h.calls[1].context, h.calls[0].context);
	assert.equal(h.session.isIdle, true);
	assert.equal(h.state.toolExecutions, 1, "a warm-response tool call is never executed");
	assert.equal(
		h.manager.getBranch().filter((entry) => entry.type === "custom" && entry.customType === "subagent_cache_warm_usage")
			.length,
		1,
	);
});

void test("editing an old custom roster invalidates the semantic prefix", async (t) => {
	const h = await cacheWarmingSession(t);
	h.manager.appendContextEdit(h.rosterId, { content: "Changed roster" });
	await h.tick(270_000);
	assert.equal(h.calls.length, 1);
	assert.deepEqual(h.warmer.status, {
		state: "inactive",
		reason: "request-changed",
	});
});

void test("new operator input replaces the old request schedule without blocking the parent", async (t) => {
	const h = await cacheWarmingSession(t);
	await h.tick(200_000);
	await h.session.prompt("New task.");
	assert.equal(h.session.isIdle, true);
	assert.equal(h.calls.length, 2);
	await h.tick(70_000);
	assert.equal(h.calls.length, 2, "old request's deadline was cancelled");
	await h.tick(200_000);
	assert.equal(h.calls.length, 3);
});

void test("a run-local prompt section does not stop the settled replay", async (t) => {
	// Pi drops run-local prompt options before agent_settled, so the idle prompt
	// legitimately differs from the prompt the captured request carried.
	const h = await cacheWarmingSession(t, {
		extension: (pi) => {
			pi.on("before_agent_start", (event) => {
				event.systemPromptOptions.sections.mcp_servers = "Offline server listing.";
			});
		},
	});

	assert.equal(h.calls.length, 1);
	await h.tick(270_000);
	assert.equal(h.calls.length, 2, "the settled wait still warms");
	assert.deepEqual(h.calls[1].context, h.calls[0].context);
});

void test("steering during a run does not close capture for the request that follows it", async (t) => {
	let release!: () => void;

	const toolGate = new Promise<void>((resolve) => {
		release = resolve;
	});

	const h = await cacheWarmingSession(t, { toolGate });

	try {
		await h.session.steer("Continue with the delegate.");
		release();
		await h.prompt;
		assert.equal(h.calls.length, 2, "steering produced a second parent request in the same run");
		await h.tick(270_000);
		assert.equal(h.calls.length, 3, "the settled wait warms from the newer request");
		assert.deepEqual(h.calls[2].context, h.calls[1].context);
	} finally {
		release();
		await h.prompt;
	}
});

void test("an abort reported only by agent_settled cancels the wait without Escape", () => {
	const recorder = new ExtensionRecorder();
	const ctx = extensionContext({ model: lifecycleModel });
	const warmer = new RecordingWarmer();
	const lifecycle = registerCacheWarmingLifecycle(recorder, warmer, new AbortController().signal, () => false);
	recorder.emit({ type: "session_start", reason: "startup" }, ctx);
	recorder.emit({ type: "agent_start" }, ctx);
	lifecycle.capture(stubRequest());
	// Pi 1.1.0 reports an RPC or SDK abort only here; Pi 0.99.2's event has no such field.
	const abortedSettlement = { type: "agent_settled", aborted: true } as const;
	recorder.emit(abortedSettlement, ctx);
	assert.equal(warmer.started.length, 0);
	lifecycle.dispose();
});

void test("a request that arrives after the run settled is not captured for a later settlement", () => {
	const recorder = new ExtensionRecorder();
	const ctx = extensionContext({ model: lifecycleModel });
	const warmer = new RecordingWarmer();
	const lifecycle = registerCacheWarmingLifecycle(recorder, warmer, new AbortController().signal, () => false);
	recorder.emit({ type: "session_start", reason: "startup" }, ctx);
	recorder.emit({ type: "agent_start" }, ctx);
	recorder.emit({ type: "agent_settled", aborted: false }, ctx);

	// The run is over: nothing the parent sends now belongs to it.
	lifecycle.capture(stubRequest());
	recorder.emit({ type: "agent_settled", aborted: false }, ctx);

	assert.equal(warmer.started.length, 0);
	lifecycle.dispose();
});

void test("operator input while the post-steer request is in flight discards that request", async (t) => {
	let releaseTool!: () => void;
	let releasePayload!: () => void;
	let secondInFlight!: () => void;

	const toolGate = new Promise<void>((resolve) => {
		releaseTool = resolve;
	});

	const payloadGate = new Promise<void>((resolve) => {
		releasePayload = resolve;
	});

	const inFlight = new Promise<void>((resolve) => {
		secondInFlight = resolve;
	});

	let requests = 0;

	const h = await cacheWarmingSession(t, {
		toolGate,
		extension: (pi) => {
			pi.on("before_provider_request", async () => {
				if (++requests !== 2) return;
				secondInFlight();
				await payloadGate;
			});
		},
	});

	await h.session.steer("Continue with the delegate.");
	releaseTool();
	await inFlight;
	// Capture reopens when a request starts, so input after that start must still discard it.
	await h.session.extensionRunner.emitInput("stop", undefined, "interactive");
	releasePayload();
	await h.prompt;
	await h.tick(270_000);
	assert.equal(h.calls.length, 2);
	assert.deepEqual(h.warmer.status, { state: "inactive", reason: "input" });
});

void test("Escape cancels the supplemental schedule without consuming the key", async (t) => {
	const h = await cacheWarmingSession(t);
	assert.equal(h.escape(), undefined);
	await h.session.extensionRunner.emit({ type: "agent_settled", aborted: false });
	await h.tick(270_000);
	assert.equal(h.calls.length, 1);
});

for (const type of [
	"session_before_compact",
	"session_compact",
	"session_before_tree",
	"session_tree",
	"session_before_switch",
	"session_before_fork",
	"model_select",
	"thinking_level_select",
] as const) {
	void test(`${type} invalidates capture before a later settlement`, async (t) => {
		const h = await cacheWarmingSession(t);
		// SAFETY: This controlled loader installs only our lifecycle handlers.
		// These cancellation handlers intentionally read no event payload fields,
		// so the minimal payload omits the real event's required data.
		// oxlint-disable-next-line typescript/no-unsafe-type-assertion -- see SAFETY above; the payload-carrying members are unread by these handlers.
		await h.session.extensionRunner.emit({ type } as Extract<ExtensionEvent, { type: typeof type }>);
		await h.session.extensionRunner.emit({ type: "agent_settled", aborted: false });
		await h.tick(270_000);
		assert.equal(h.calls.length, 1);
	});
}

for (const reason of ["quit", "reload", "new", "resume", "fork"] as const) {
	void test(`${reason} shutdown cancels replay even with a stale coordinator stop mark`, async (t) => {
		const h = await cacheWarmingSession(t);
		h.state.legacyStop = true;
		await h.session.extensionRunner.emit({ type: "session_shutdown", reason });
		await h.session.extensionRunner.emit({ type: "agent_settled", aborted: false });
		await h.tick(270_000);
		assert.equal(h.calls.length, 1);
	});
}

void test("legacy coordinator-only shutdown preserves the settled wait", async (t) => {
	const h = await cacheWarmingSession(t);
	h.state.legacyStop = true;
	// SAFETY: Older Pi versions omit reason for the coordinator-only stop.
	// The production handler explicitly supports that legacy event shape.
	// oxlint-disable-next-line typescript/no-unsafe-type-assertion -- see SAFETY above; the legacy shape predates the required reason field.
	await h.session.extensionRunner.emit({ type: "session_shutdown" } as Extract<
		ExtensionEvent,
		{ type: "session_shutdown" }
	>);
	await h.tick(270_000);
	assert.equal(h.calls.length, 2);
	assert.equal(h.state.legacyStop, true, "the main subagents handler owns consuming the stop mark");
});

void test("module replacement cancels replay even without another lifecycle event", async (t) => {
	const h = await cacheWarmingSession(t);
	h.lifetime.abort();
	h.lifetime.abort();
	await h.tick(270_000);
	assert.equal(h.calls.length, 1);
});

void test("an aborted boundary cannot rearm the last captured request", async (t) => {
	const h = await cacheWarmingSession(t);
	await h.session.extensionRunner.emitBoundary({ type: "agent_before_settle", outcome: "aborted" }, () => {
		const projection = h.manager.buildSessionProjection();

		return {
			contextEntries: projection.entries,
			contextMessages: projection.messages,
			llmMessages: [],
			pendingMessages: [],
			canContinue: false,
		};
	});
	await h.session.extensionRunner.emit({ type: "agent_settled", aborted: false });
	await h.tick(270_000);
	assert.equal(h.calls.length, 1);
});

void test("an adapter veto or persisted mode change suppresses the settled replay", async (t) => {
	const h = await cacheWarmingSession(t);
	h.state.veto = true;
	await h.tick(270_000);
	assert.equal(h.calls.length, 1);
	assert.deepEqual(h.warmer.status, {
		state: "inactive",
		reason: "provider-veto",
	});
	h.state.veto = false;
	await h.session.prompt("New task.");
	h.settings.setCacheWarmingMode("off");
	await h.tick(270_000);
	assert.equal(h.calls.length, 2);
});

void test("supplemental warming through the real provider seam stops at one missCost", async (t) => {
	const h = await cacheWarmingSession(t);
	assert.equal(h.calls.length, 1);

	for (let n = 0; n < 13; n++) {
		// oxlint-disable-next-line no-await-in-loop -- each budget-gated cycle needs the previous replay's recorded charge.
		await h.tick(270_000);
	}

	assert.equal(h.calls.length, 12, "eleven warms fit one missCost; the twelfth is refused");
	assert.equal(
		h.manager.getBranch().filter((entry) => entry.type === "custom" && entry.customType === "subagent_cache_warm_usage")
			.length,
		11,
	);
	assert.deepEqual(h.warmer.status, {
		state: "inactive",
		reason: "budget-reached",
	});
	await h.tick(8 * 60 * 60_000);
	assert.equal(h.calls.length, 12);
});

void test("republishing a capture through the lifecycle carries the same wait identity", () => {
	const recorder = new ExtensionRecorder();
	const ctx = extensionContext({ model: lifecycleModel });

	const warmer = new RecordingWarmer();
	const lifecycle = registerCacheWarmingLifecycle(recorder, warmer, new AbortController().signal, () => false);

	const sessionStart = { type: "session_start", reason: "startup" } as const;
	const agentStart = { type: "agent_start" } as const;
	const agentSettled = { type: "agent_settled", aborted: false } as const;

	recorder.emit(sessionStart, ctx);
	recorder.emit(agentStart, ctx);

	const captureId = Symbol("captured parent request");

	const request: DelegatedWarmRequest = {
		captureId,
		startedAt: 0,
		cacheWrittenAt: 0,
		plan: { kind: "ineligible", reason: "unsupported-replay" },
		isCurrent: () => true,
		decide: async () => "warm",
		replay: async () => {
			throw new Error("never dispatched by this stub");
		},
		recordUsage: () => {},
	};

	lifecycle.capture(request);
	// The provider republishes the same capture after a confirmed native refresh,
	// while the parent run is still accepting captures.
	lifecycle.capture({ ...request, cacheWrittenAt: 270_000 });
	recorder.emit(agentSettled, ctx);

	assert.equal(warmer.started.length, 1);
	assert.equal(warmer.started[0].captureId, captureId, "the republished capture keeps the producer's identity");
	assert.equal(warmer.started[0].cacheWrittenAt, 270_000);
	lifecycle.dispose();
});

void test("the idle prompt at settlement, not the run's prompt, is what a later prompt change is compared with", () => {
	const recorder = new ExtensionRecorder();
	let prompt = "base + run-local section";
	const ctx = extensionContext({ model: lifecycleModel, getSystemPrompt: () => prompt });
	const warmer = new RecordingWarmer();
	const lifecycle = registerCacheWarmingLifecycle(recorder, warmer, new AbortController().signal, () => false);
	recorder.emit({ type: "session_start", reason: "startup" }, ctx);
	recorder.emit({ type: "agent_start" }, ctx);
	lifecycle.capture(stubRequest());
	// Pi drops run-local prompt options before agent_settled.
	prompt = "base";
	recorder.emit({ type: "agent_settled", aborted: false }, ctx);
	assert.equal(warmer.started.length, 1);
	assert.equal(warmer.started[0].isCurrent(), true, "the dropped run-local section is not a change");
	prompt = "base + a new skill";
	assert.equal(warmer.started[0].isCurrent(), false, "a change after settlement still invalidates the wait");
	lifecycle.dispose();
});

void test("a fresh request reopens capture after in-run input, and never after settlement", () => {
	const recorder = new ExtensionRecorder();
	const ctx = extensionContext({ model: lifecycleModel });
	const warmer = new RecordingWarmer();
	const lifecycle = registerCacheWarmingLifecycle(recorder, warmer, new AbortController().signal, () => false);
	recorder.emit({ type: "session_start", reason: "startup" }, ctx);
	recorder.emit({ type: "agent_start" }, ctx);
	lifecycle.capture(stubRequest());
	recorder.emit({ type: "input", text: "steer", source: "interactive" }, ctx);
	lifecycle.capture(stubRequest());
	recorder.emit({ type: "agent_settled", aborted: false }, ctx);
	assert.equal(warmer.started.length, 0, "input discards the older request; nothing fresh was observed yet");

	recorder.emit({ type: "agent_start" }, ctx);
	recorder.emit({ type: "input", text: "steer", source: "interactive" }, ctx);
	lifecycle.reopen();
	lifecycle.capture(stubRequest());
	recorder.emit({ type: "agent_settled", aborted: false }, ctx);
	assert.equal(warmer.started.length, 1, "a fresh validated request is captured after the in-run input");

	lifecycle.invalidate();
	lifecycle.reopen();
	lifecycle.capture(stubRequest());
	recorder.emit({ type: "agent_settled", aborted: false }, ctx);
	assert.equal(warmer.started.length, 1, "no run is active, so reopen cannot admit a capture");
	lifecycle.dispose();
});

void test("a repeated settlement keeps the first idle prompt, so an in-between prompt change is still seen", () => {
	const recorder = new ExtensionRecorder();
	let prompt = "base";
	const ctx = extensionContext({ model: lifecycleModel, getSystemPrompt: () => prompt });
	const warmer = new RecordingWarmer();
	const lifecycle = registerCacheWarmingLifecycle(recorder, warmer, new AbortController().signal, () => false);
	recorder.emit({ type: "session_start", reason: "startup" }, ctx);
	recorder.emit({ type: "agent_start" }, ctx);
	lifecycle.capture(stubRequest());
	recorder.emit({ type: "agent_settled", aborted: false }, ctx);
	prompt = "base + a new skill";
	recorder.emit({ type: "agent_settled", aborted: false }, ctx);
	assert.equal(warmer.started.at(-1)?.isCurrent(), false);
	lifecycle.dispose();
});

void test("an unreadable prompt at settlement cancels warming instead of throwing", () => {
	const recorder = new ExtensionRecorder();
	let readable = true;

	const ctx = extensionContext({
		model: lifecycleModel,
		getSystemPrompt: () => {
			if (!readable) throw new Error("stale context");

			return "base";
		},
	});

	const warmer = new RecordingWarmer();
	const lifecycle = registerCacheWarmingLifecycle(recorder, warmer, new AbortController().signal, () => false);
	recorder.emit({ type: "session_start", reason: "startup" }, ctx);
	recorder.emit({ type: "agent_start" }, ctx);
	lifecycle.capture(stubRequest());
	readable = false;
	recorder.emit({ type: "agent_settled", aborted: false }, ctx);
	assert.equal(warmer.started.length, 0);
	lifecycle.dispose();
});

void test("a replacement session does not inherit the old session's active run", () => {
	const recorder = new ExtensionRecorder();
	const ctx = extensionContext({ model: lifecycleModel });
	const warmer = new RecordingWarmer();
	const lifecycle = registerCacheWarmingLifecycle(recorder, warmer, new AbortController().signal, () => false);
	recorder.emit({ type: "session_start", reason: "startup" }, ctx);
	recorder.emit({ type: "agent_start" }, ctx);
	recorder.emit({ type: "session_start", reason: "new" }, ctx);
	lifecycle.reopen();
	lifecycle.capture(stubRequest());
	recorder.emit({ type: "agent_settled", aborted: false }, ctx);
	assert.equal(warmer.started.length, 0);
	lifecycle.dispose();
});

/** The warms a session recorded: Pi's own (`usage` entries) and this extension's (`custom` entries). */
function recordedWarms(h: Awaited<ReturnType<typeof cacheWarmingSession>>) {
	const branch = h.manager.getBranch();

	return {
		native: branch.filter((entry) => entry.type === "usage" && entry.kind === "cache_warm").length,
		delegated: branch.filter((entry) => entry.type === "custom" && entry.customType === "subagent_cache_warm_usage")
			.length,
	};
}

// Pi 1.5.2 stops its own warmer when a run settles. If a later Pi warms waits itself, exactly one of the two may warm
// each wait, never both. (Pi's decisions during a run are covered by the provider suite's native-warming test.)
void test("when Pi's real warmer keeps a wait warm and decides first, only Pi warms it", async (t) => {
	const h = await cacheWarmingSession(t, { piWarmsWaits: true });
	assert.equal(h.session.isIdle, true);
	const before = h.calls.length;

	for (const cycle of [1, 2, 3]) {
		// oxlint-disable-next-line no-await-in-loop -- each cycle follows the previous refresh.
		await h.tick(270_000);
		assert.equal(h.calls.length, before + cycle, `one warm request in cycle ${cycle}`);
		assert.deepEqual(recordedWarms(h), { native: cycle, delegated: 0 }, `Pi warmed cycle ${cycle} alone`);
	}

	assert.deepEqual(h.warmer.status, { state: "inactive", reason: "native-warms-waits" });
	assert.deepEqual(h.notices, [], "the hand-over needs nothing from the user, so nothing is shown");
});

void test("when Pi's real warmer keeps a wait warm but this wait warmed first, Pi is vetoed and only this wait warms", async (t) => {
	// Hold Pi's own decision (priced at Pi's idle probability) until this wait's warm has gone out.
	let release: (() => void) | undefined;

	const piDecisionGate = new Promise<void>((done) => {
		release = done;
	});

	const h = await cacheWarmingSession(t, {
		piWarmsWaits: true,
		extension: (pi) => {
			pi.on("cache_warming_decision", async (event) => {
				if (event.continuationProbability < 1) await piDecisionGate;
			});
		},
	});

	const before = h.calls.length;

	await h.tick(270_000);
	assert.deepEqual(recordedWarms(h), { native: 0, delegated: 1 });
	release?.();
	await h.tick(0);
	assert.equal(h.calls.length, before + 1, "Pi's vetoed warm never went out");
	assert.deepEqual(h.session.cacheWarmingStatus, {
		state: "inactive",
		reason: "stopped by extension",
		decision: h.session.cacheWarmingStatus?.decision,
		extensionOverride: true,
	});

	for (const cycle of [2, 3]) {
		// oxlint-disable-next-line no-await-in-loop -- each cycle follows the previous refresh.
		await h.tick(270_000);
		assert.equal(h.calls.length, before + cycle, `one warm request in cycle ${cycle}`);
		assert.deepEqual(recordedWarms(h), { native: 0, delegated: cycle });
	}

	assert.deepEqual(h.notices, [], "the hand-over needs nothing from the user, so nothing is shown");
});

void test("when Pi's real warmer decides while this wait's own decision is still pending, only Pi warms", async (t) => {
	// Hold both decisions, then let Pi's finish first: this wait has not sent anything yet, so it must give way.
	let releasePi: (() => void) | undefined;
	let releaseOwn: (() => void) | undefined;

	const piGate = new Promise<void>((done) => {
		releasePi = done;
	});

	const ownGate = new Promise<void>((done) => {
		releaseOwn = done;
	});

	const h = await cacheWarmingSession(t, {
		piWarmsWaits: true,
		extension: (pi) => {
			pi.on("cache_warming_decision", async (event) => {
				await (event.continuationProbability < 1 ? piGate : ownGate);
			});
		},
	});

	const before = h.calls.length;

	await h.tick(270_000);
	assert.equal(h.calls.length, before, "both decisions are pending");
	releasePi?.();
	await h.tick(0);
	releaseOwn?.();
	await h.tick(0);
	assert.equal(h.calls.length, before + 1);
	assert.deepEqual(recordedWarms(h), { native: 1, delegated: 0 });
	assert.deepEqual(h.warmer.status, { state: "inactive", reason: "native-warms-waits" });
});
