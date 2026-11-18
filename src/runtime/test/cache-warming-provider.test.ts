// oxlint-disable-next-line import/no-unassigned-import -- side-effect-only: the test baseline (environment reset)
import "../../../test/support/index.ts";
import assert from "node:assert/strict";
import { test } from "node:test";
import type { Api, Model, ProviderHeaders } from "@earendil-works/pi-ai";
import { type CacheWarmingDecisionEventResult, ExtensionRunner, ModelRuntime } from "@earendil-works/pi-coding-agent";
import { observeCacheRuntime } from "../cache-warming-runtime.ts";
import { cacheWarmingSession } from "../../../test/support/cache-warming-session.ts";

/** Read a prototype method as a value without referencing it unbound. */
function prototypeMethod<K extends keyof T, T>(proto: T, key: K): T[K] {
	const descriptor = Object.getOwnPropertyDescriptor(proto, key);
	assert.ok(descriptor, "the method exists on the prototype");

	return descriptor.value;
}

void test("the production adapter reruns dynamic headers and payload hooks with fresh credentials", async (t) => {
	const h = await cacheWarmingSession(t);
	assert.equal(h.calls[0].options.headers?.["x-test-dynamic"], "1");
	await h.runtime.setRuntimeApiKey("offline", "rotated-key");
	await h.tick(270_000);
	assert.equal(h.calls.length, 2);
	assert.equal(h.calls[1].options.headers?.["x-test-dynamic"], "2");
	assert.equal(h.calls[1].options.apiKey, "rotated-key");
	assert.equal(h.state.payloadCalls, 2);
	assert.equal(h.state.vetoCalls, 1, "the real existing veto chain was invoked");
});

void test("a delegated refresh neither continues nor replaces the session's provider thread", async (t) => {
	// Pi 1.5.1 keeps server-side continuation state per session (Anthropic message threads); a refresh that
	// recorded its one-token reply there would make the next real request continue from the refresh.
	const h = await cacheWarmingSession(t);
	assert.equal(h.calls[0].options.disableContinuation, undefined, "the real request uses the thread");
	await h.tick(270_000);
	assert.equal(h.calls.length, 2);
	assert.equal(h.calls[1].options.disableContinuation, true);
});

void test("the decision event reports the active-run probability that the planner priced", async (t) => {
	const h = await cacheWarmingSession(t);
	await h.tick(270_000);
	assert.equal(h.state.decisions.length, 1);
	const [decision] = h.state.decisions;
	assert.equal(decision.action, "warm");
	assert.equal(decision.continuationProbability, 1);

	// Independent check: 100% * missCost - warmCost matches the $1.049975 plan.
	const savings = decision.continuationProbability * decision.missCost - decision.warmCost;

	assert.ok(Math.abs(savings - 1.049975) < 1e-9);
});

void test("a veto still stops a warm request that the active-run economics approved", async (t) => {
	const h = await cacheWarmingSession(t);
	h.state.veto = true;
	await h.tick(270_000);
	assert.equal(h.calls.length, 1);
	assert.equal(h.state.decisions[0]?.continuationProbability, 1);
});

for (const api of ["openai-responses", "openai-completions"] as const) {
	void test(`${api} uses the same bounded replay path without an Anthropic-only restriction`, async (t) => {
		const h = await cacheWarmingSession(t, { api });
		await h.tick(270_000);
		assert.equal(h.calls.length, 2);
		assert.equal(h.state.toolExecutions, 1);
		assert.equal(h.calls[1].options.headers?.["x-test-dynamic"], "2");
	});
}

for (const api of ["openai-codex-responses", "unproven-api"] as const) {
	void test(`${api} remains excluded even when cache lifetime metadata is present`, async (t) => {
		const h = await cacheWarmingSession(t, { api });
		await h.tick(8 * 60 * 60_000);
		assert.equal(h.calls.length, 1);
	});
}

void test("Responses Lite cannot be enabled by a later warm override", async (t) => {
	const h = await cacheWarmingSession(t, {
		api: "openai-responses",
		extension: (pi) => {
			pi.on("before_provider_headers", (event) => {
				event.headers["x-openai-internal-codex-responses-lite"] = "true";
			});
			pi.on("cache_warming_decision", () => ({ action: "warm" }));
		},
	});

	await h.tick(270_000);
	assert.equal(h.calls.length, 1);
});

void test("the provider's encoded one-hour override selects the long lifetime", async (t) => {
	const h = await cacheWarmingSession(t, { retention: "long" });
	await h.tick(270_000);
	assert.equal(h.calls.length, 1);
	await h.tick(2_970_000);
	assert.equal(h.calls.length, 2);
	assert.equal(h.calls[1].options.maxTokens, 1);
});

void test("a changed outgoing retention stops before the provider dispatches a warm request", async (t) => {
	const h = await cacheWarmingSession(t);
	h.state.retention = "long";
	await h.tick(270_000);
	assert.equal(h.calls.length, 1);
	await h.tick(3_240_000);
	assert.equal(h.calls.length, 1);
});

for (const hook of ["header", "payload", "veto"] as const) {
	void test(`a failing ${hook} hook cannot fall back to permissive supplemental replay`, async (t) => {
		const h = await cacheWarmingSession(t, {
			expectedErrors: [`${hook} hook failed`],
		});

		h.state.hookFailure = hook;
		await h.tick(270_000);
		assert.equal(h.calls.length, 1);
		await h.tick(270_000);
		assert.equal(h.calls.length, 1);
		assert.equal(h.warmer.status.state, "inactive");
	});
}

void test("provider registration is preserved and a later replacement invalidates replay", async (t) => {
	const h = await cacheWarmingSession(t);
	const before = h.runtime.getRegisteredProviderConfig("offline");
	assert.ok(before?.streamSimple);
	const delegate = before.streamSimple;
	h.runtime.registerProvider("offline", {
		api: "anthropic-messages",
		streamSimple: (model, context, options) => delegate(model, context, options),
	});
	await h.tick(270_000);
	assert.equal(h.calls.length, 1);
	assert.deepEqual(h.warmer.status, {
		state: "inactive",
		reason: "request-changed",
	});
});

void test("a later runtime method wrapper disables replay and is never overwritten during cleanup", async (t) => {
	const baseline = prototypeMethod(ModelRuntime.prototype, "streamSimple");
	const h = await cacheWarmingSession(t);
	const ours = prototypeMethod(ModelRuntime.prototype, "streamSimple");

	const later: ModelRuntime["streamSimple"] = function (this: ModelRuntime, model, context, options) {
		return ours.call(this, model, context, options);
	};

	ModelRuntime.prototype.streamSimple = later;

	try {
		await h.tick(270_000);
		assert.equal(h.calls.length, 1);
		h.lifetime.abort();
		assert.equal(prototypeMethod(ModelRuntime.prototype, "streamSimple"), later);
	} finally {
		// The test owns the later wrapper and there are no other leases here.
		ModelRuntime.prototype.streamSimple = baseline;
	}
});

void test("an auxiliary request sharing the parent's session, signal and model cannot reopen invalidated capture", async (t) => {
	let release!: () => void;

	const toolGate = new Promise<void>((resolve) => {
		release = resolve;
	});

	const h = await cacheWarmingSession(t, { toolGate });

	try {
		assert.ok(h.session.model);
		await h.session.setModel({ ...h.session.model, id: "offline-next" });
		assert.deepEqual(h.warmer.status, { state: "inactive", reason: "model_select" });
		assert.ok(h.session.model);

		await h.runtime
			.streamSimple(
				h.session.model,
				{ messages: [{ role: "user", content: "Generate a short title.", timestamp: Date.now() }] },
				{
					sessionId: h.manager.getSessionId(),
					signal: h.calls[0].options.signal,
					transformHeaders: async (headers: ProviderHeaders) => headers,
					cacheRetention: "short",
				},
			)
			.result();
		release();
		await h.prompt;
		await h.tick(270_000);
		assert.equal(h.calls.length, 2, "only the parent request and the auxiliary request reached the provider");
		assert.deepEqual(h.warmer.status, { state: "inactive", reason: "model_select" });
	} finally {
		release();
		await h.prompt;
	}
});

void test("ordinary cleanup restores the exact methods present before registration", async (t) => {
	const emit = prototypeMethod(ExtensionRunner.prototype, "emit");
	const stream = prototypeMethod(ModelRuntime.prototype, "streamSimple");
	const h = await cacheWarmingSession(t);
	h.lifetime.abort();
	h.lifetime.abort();
	assert.equal(prototypeMethod(ExtensionRunner.prototype, "emit"), emit);
	assert.equal(prototypeMethod(ModelRuntime.prototype, "streamSimple"), stream);
});

void test("unrelated direct model calls cannot replace this parent's captured request", async (t) => {
	const h = await cacheWarmingSession(t);
	assert.ok(h.session.model);
	await h.runtime
		.streamSimple(
			h.session.model,
			{
				messages: [{ role: "user", content: "Other request", timestamp: Date.now() }],
			},
			{ sessionId: "unrelated-session" },
		)
		.result();
	await h.tick(270_000);
	assert.equal(h.calls.length, 3);
	assert.deepEqual(h.calls[2].context, h.calls[0].context);
	assert.notDeepEqual(h.calls[2].context, h.calls[1].context);
});

void test("native active-run warming stays intact and settlement uses its latest refresh", async (t) => {
	let release: (() => void) | undefined;

	const toolGate = new Promise<void>((done) => {
		release = done;
	});

	const h = await cacheWarmingSession(t, { toolGate });

	try {
		await h.tick(270_000);
		assert.equal(h.calls.length, 2, "only the native warmer runs while the parent is active");
		assert.ok(release);
		release();
		await h.prompt;
		assert.equal(h.session.isIdle, true);
		assert.deepEqual(h.warmer.status, {
			state: "scheduled",
			nextWarmAt: 540_000,
			expiresAt: 3_600_000,
		});
		await h.tick(269_000);
		assert.equal(h.calls.length, 2);
		await h.tick(1000);
		assert.equal(h.calls.length, 3);
	} finally {
		release?.();
		await h.prompt;
	}
});

void test("releasing one runtime lease leaves other sessions' observation intact", async (t) => {
	const baseline = prototypeMethod(ModelRuntime.prototype, "streamSimple");
	const h = await cacheWarmingSession(t);

	const second = observeCacheRuntime({
		request: () => undefined,
		fail: () => assert.fail("observer failed"),
	});

	assert.ok(second);

	try {
		h.lifetime.abort();
		assert.equal(second.intact(), true);
		assert.notEqual(prototypeMethod(ModelRuntime.prototype, "streamSimple"), baseline);
	} finally {
		second.dispose();
	}

	assert.equal(prototypeMethod(ModelRuntime.prototype, "streamSimple"), baseline);
});

void test("a nested child that loads pi-subagents warms for its unfinished grandchild through the same path", async (t) => {
	const h = await cacheWarmingSession(t, {
		childIdentity: {
			PI_SUBAGENT_AGENT: "worker",
			PI_SUBAGENT_PARENT_SESSION: "/tmp/parent-session.jsonl",
		},
	});

	// The parent settled; Pi's native warmer is not running for it.
	assert.equal(h.session.isIdle, true);
	assert.equal(h.session.cacheWarmingStatus?.state, "inactive");
	assert.equal(h.calls.length, 1);
	await h.tick(270_000);
	assert.equal(h.calls.length, 2, "one supplemental replay after 270 seconds");
	assert.equal(h.calls[1].options.maxTokens, 1);
	assert.equal(h.state.decisions[0]?.continuationProbability, 1);
});

void test("a decision contract change falls back to native instead of permitting a replay", async (t) => {
	const h = await cacheWarmingSession(t, {
		extension: (pi) => {
			pi.on("cache_warming_decision", () => {
				// Smuggle an off-contract action value without an unsafe assertion.
				const decision: CacheWarmingDecisionEventResult = {};
				Object.defineProperty(decision, "action", { value: "disallow" });

				return decision;
			});
		},
	});

	await h.tick(270_000);

	assert.equal(h.calls.length, 1, "only the parent request is dispatched, never a replay");
	assert.equal(h.warmer.status.state, "inactive");
	assert.ok(
		h.notices.some((notice) => notice.includes("Pi's warming decision contract changed.")),
		"the operator learns why warming stopped",
	);
});

void test("a replay payload hook that resumes after disposal aborts the warm before the provider dispatches it", async (t) => {
	let releasePayload: (() => void) | undefined;
	let payloadRequests = 0;

	const h = await cacheWarmingSession(t, {
		extension: (pi) => {
			pi.on("before_provider_request", async () => {
				payloadRequests++;

				// Hold the second outgoing payload (the replay's) until the test has
				// torn the adapter down, then let the replay's own guard decide.
				if (payloadRequests === 2)
					await new Promise<void>((resolve) => {
						releasePayload = resolve;
					});
			});
		},
	});

	await h.tick(270_000);
	assert.equal(payloadRequests, 2, "the replay's outgoing payload hook is pending");
	assert.equal(h.calls.length, 1, "the replay is not dispatched while its payload hook waits");
	h.lifetime.abort();
	assert.ok(releasePayload);
	releasePayload();
	await h.tick(1000);
	assert.equal(h.calls.length, 1, "the stale replay never reaches the provider");
	assert.deepEqual(h.warmer.status, { state: "inactive", reason: "disposed" });
	assert.equal(
		h.manager.getBranch().filter((entry) => entry.type === "custom" && entry.customType === "subagent_cache_warm_usage")
			.length,
		0,
		"the aborted warm records no usage",
	);
	assert.equal(h.notices.length, 0, "the disposal is not a compatibility fallback");
});

void test("a replay header hook that resumes after disposal aborts the warm before the provider dispatches it", async (t) => {
	let releaseHeaders: (() => void) | undefined;
	let headerRequests = 0;

	const h = await cacheWarmingSession(t, {
		extension: (pi) => {
			pi.on("before_provider_headers", async (event) => {
				headerRequests++;

				// Hold the second outgoing header hook (the replay's) until the test
				// has torn the adapter down, then let the replay's own guard decide.
				if (headerRequests === 2) {
					await new Promise<void>((resolve) => {
						releaseHeaders = resolve;
					});
				}

				event.headers["x-test-gated"] = "1";
			});
		},
	});

	await h.tick(270_000);
	assert.equal(headerRequests, 2, "the replay's outgoing header hook is pending");
	assert.equal(h.calls.length, 1, "the replay is not dispatched while its header hook waits");
	h.lifetime.abort();
	assert.ok(releaseHeaders);
	releaseHeaders();
	await h.tick(1000);
	assert.equal(h.calls.length, 1, "the stale replay never reaches the provider");
	assert.deepEqual(h.warmer.status, { state: "inactive", reason: "disposed" });
	assert.equal(
		h.manager.getBranch().filter((entry) => entry.type === "custom" && entry.customType === "subagent_cache_warm_usage")
			.length,
		0,
		"the aborted warm records no usage",
	);
});

void test("a replay whose outgoing headers enable Responses Lite aborts before the provider dispatches it", async (t) => {
	let headerRequests = 0;

	const h = await cacheWarmingSession(t, {
		extension: (pi) => {
			pi.on("before_provider_headers", (event) => {
				headerRequests++;

				// Only the replay's outgoing headers carry the override; the parent
				// capture must stay alive so the replay reaches its own header guard.
				if (headerRequests === 2) event.headers["x-openai-internal-codex-responses-lite"] = "true";
			});
		},
	});

	await h.tick(270_000);
	assert.equal(headerRequests, 2);
	assert.equal(h.calls.length, 1, "the warm never reaches the provider with the overridden header policy");
	assert.deepEqual(h.warmer.status, { state: "inactive", reason: "replay-failed" });
	assert.equal(
		h.manager.getBranch().filter((entry) => entry.type === "custom" && entry.customType === "subagent_cache_warm_usage")
			.length,
		1,
		"the failed warm is still accounted",
	);
});

void test("the planner is priced on the full captured prompt, including cache-written tokens", async (t) => {
	const h = await cacheWarmingSession(t, {
		usage: {
			input: 0,
			output: 1,
			cacheRead: 200_000,
			cacheWrite: 100_000,
			totalTokens: 300_001,
			cost: {
				input: 0,
				output: 0.000025,
				cacheRead: 0.1,
				cacheWrite: 0.625,
				total: 0.725025,
			},
		},
	});

	await h.tick(270_000);
	assert.equal(h.state.decisions.length, 1);
	const [decision] = h.state.decisions;

	// Independent pricing check for the 300k-token prefix (200k cached, 100k written):
	// warm = cacheRead(300k) + 1 output token; miss = full cache-write repricing of the prefix.
	assert.equal(decision.warmCost, 0.150025);
	assert.equal(decision.missCost, 1.725);
});

void test("the capture gate refuses disabled retention and requests carrying their own credentials", async (t) => {
	let release!: () => void;

	const toolGate = new Promise<void>((resolve) => {
		release = resolve;
	});

	const h = await cacheWarmingSession(t, { toolGate });

	// The in-flight parent request's options carry the live session signal.
	const real = h.calls[0];

	const probeModel: Model<Api> = {
		id: "offline",
		name: "Offline fixture",
		provider: "offline",
		api: "anthropic-messages",
		baseUrl: "https://invalid.example",
		reasoning: false,
		input: ["text"],
		contextWindow: 1_000_000,
		maxTokens: 1000,
		promptCache: { short: 300, long: 3600 },
		cost: { input: 5, output: 25, cacheRead: 0.5, cacheWrite: 6.25 },
	};

	const base = {
		sessionId: h.manager.getSessionId(),
		signal: real.options.signal,
		transformHeaders: async (headers: ProviderHeaders) => headers,
		cacheRetention: "short" as const,
	};

	// A supplemental probe with retention disabled must never become a capture.
	await h.runtime
		.streamSimple(probeModel, real.context, { ...base, cacheRetention: "none" })
		.result()
		.catch(() => undefined);

	// A supplemental probe carrying its own credentials is refused the same way.
	await h.runtime
		.streamSimple(probeModel, real.context, { ...base, apiKey: "offline-key" })
		.result()
		.catch(() => undefined);

	assert.equal(h.calls.length, 3, "both probes ran as ordinary requests; neither was captured");

	release();
	await h.prompt;

	// The refused probes invalidated the pending capture: no supplemental warm follows.
	await h.tick(270_000);
	assert.equal(h.calls.length, 3, "the guard vetoed the pending warm; no replay was dispatched");
	assert.equal(h.warmer.status.state, "inactive");
});

void test("a settled parent warms while its background job runs, and stops as soon as the job ends", async (t) => {
	const h = await cacheWarmingSession(t, { leaves: "job" });

	// The parent settled with no async child: only its running job remains.
	assert.equal(h.session.isIdle, true);
	assert.equal(h.calls.length, 1);
	await h.tick(270_000);
	assert.equal(h.calls.length, 2, "one supplemental replay while the job runs");
	h.job.settle({ exitCode: 0 });
	assert.equal(h.warmer.status.state, "inactive", "the job's end stops warming at once");
	await h.tick(270_000);
	assert.equal(h.calls.length, 2, "no replay once no job runs");
});

void test("a settled parent with no running job and no async child warms nothing", async (t) => {
	const h = await cacheWarmingSession(t, { leaves: "nothing" });

	assert.equal(h.session.isIdle, true);
	assert.equal(h.calls.length, 1);
	await h.tick(270_000);
	assert.equal(h.calls.length, 1, "no replay without delegated work");
	assert.equal(h.warmer.status.state, "inactive");
});
