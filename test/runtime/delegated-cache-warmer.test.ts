import assert from "node:assert/strict";
import { type TestContext, test } from "node:test";
import type { Api, Model, Usage } from "@earendil-works/pi-ai";
import { createCacheWarmPlanner } from "../../src/runtime/cache-warming-policy.ts";
import { loadNativeCacheSupport } from "../../src/runtime/cache-warming-runtime.ts";

const compatibility = loadNativeCacheSupport();

assert.ok(compatibility.kind === "supported", "the test SDK must support native cache policy reuse");

const nativePolicy = compatibility.native;

const planDelegatedCacheWarm = createCacheWarmPlanner(nativePolicy);

import {
	DelegatedCacheWarmer,
	type DelegatedWarmRequest,
	type DelegatedWarmUsage,
} from "../../src/runtime/delegated-cache-warmer.ts";
import { outstandingWork } from "../../src/runtime/outstanding-work.ts";
import type { RunningSubagent } from "../../src/types.ts";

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
	promptCache: { short: 300 },
	cost: { input: 5, output: 25, cacheRead: 0.5, cacheWrite: 6.25 },
};

const usage: Usage = {
	input: 0,
	output: 1,
	cacheRead: 200_000,
	cacheWrite: 0,
	totalTokens: 200_001,
	cost: {
		input: 0,
		output: 0.000025,
		cacheRead: 0.1,
		cacheWrite: 0,
		total: 0.100025,
	},
};

function child(id: string): RunningSubagent {
	return {
		id,
		name: id,
		task: "test",
		mode: "background",
		executionState: "running",
		deliveryState: "detached",
		parentClosePolicy: "terminate",
		async: true,
		sessionFile: "child.jsonl",
		startTime: 0,
		abortController: new AbortController(),
	};
}

type WarmerMode = "off" | "streaming" | "idle";

/** The warmer's mutable control knobs for one harness. */
interface WarmerControl {
	mode: WarmerMode;
	idle: boolean;
	current: boolean;
}

async function pump(): Promise<void> {
	for (let i = 0; i < 4; i++) {
		// oxlint-disable-next-line no-await-in-loop -- settle: each immediate must drain before the next so queued timers observe the flush.
		await new Promise<void>((resolve) => setImmediate(resolve));
	}
}

function harness(t: TestContext) {
	t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: 0 });
	outstandingWork.running.clear();
	outstandingWork.reset();

	const control: WarmerControl = {
		mode: "streaming",
		idle: true,
		current: true,
	};

	const calls: Array<{
		at: number;
		signal: AbortSignal;
		maxTokens: number;
		maxRetries: number;
	}> = [];

	const recorded: DelegatedWarmUsage[] = [];

	const warmer = new DelegatedCacheWarmer({
		getMode: () => control.mode,
		isIdle: () => control.idle,
		work: outstandingWork,
	});

	const request: DelegatedWarmRequest = {
		startedAt: 0,
		cacheWrittenAt: 0,
		plan: planDelegatedCacheWarm(model, { retention: "short", replay: "supported" }, 200_000),
		isCurrent: () => control.current,
		decide: async () => "warm",
		replay: async (options) => {
			calls.push({ at: Date.now(), ...options });

			return {
				provider: model.provider,
				model: model.id,
				stopReason: "stop",
				usage,
			};
		},
		recordUsage: (entry) => {
			recorded.push(entry);
		},
	};

	t.after(() => {
		warmer.cancel();
		outstandingWork.running.clear();
		outstandingWork.reset();
	});

	return {
		warmer,
		request,
		calls,
		recorded,
		control,
		async tick(ms: number) {
			t.mock.timers.tick(ms);
			await pump();
		},
	};
}

void test("one settled parent schedules one refresh at 270s regardless of child count", async (t) => {
	const h = harness(t);

	for (const id of ["one", "two", "three"]) outstandingWork.running.set(id, child(id));
	h.warmer.start(h.request);
	h.warmer.start(h.request);
	await h.tick(269_000);
	assert.equal(h.calls.length, 0);
	await h.tick(1000);
	assert.equal(h.calls.length, 1);
	assert.equal(h.calls[0].at, 270_000);
	assert.equal(h.calls[0].maxTokens, 1);
	assert.equal(h.calls[0].maxRetries, 0);
	assert.equal(h.recorded.length, 1);
	assert.deepEqual(h.recorded[0].usage, usage);
	assert.equal(h.control.idle, true, "no parent turn is started to warm a request");
});

void test("a finished chat without children sends nothing over eight hours", async (t) => {
	const h = harness(t);
	h.warmer.start(h.request);
	await h.tick(8 * 60 * 60_000);
	assert.equal(h.calls.length, 0);
	assert.deepEqual(h.warmer.status, {
		state: "inactive",
		reason: "no-owned-work",
	});
});

void test("ineligible policy cannot schedule a request even with owned work", async (t) => {
	const h = harness(t);
	outstandingWork.running.set("one", child("one"));

	for (const reason of [
		"unsupported-replay",
		"retention-disabled",
		"lifetime-unavailable",
		"insufficient-savings",
	] as const) {
		h.warmer.start({ ...h.request, plan: { kind: "ineligible", reason } });

		// oxlint-disable-next-line no-await-in-loop -- sequential ineligible-plan probes share one warmer whose horizon must not leak between reasons.
		await h.tick(8 * 60 * 60_000);
		assert.deepEqual(h.warmer.status, { state: "inactive", reason });
	}

	assert.equal(h.calls.length, 0);
});

void test("a different cache lifetime changes actual dispatch timing", async (t) => {
	const h = harness(t);
	outstandingWork.running.set("one", child("one"));
	h.warmer.start({
		...h.request,
		plan: planDelegatedCacheWarm(
			{ ...model, promptCache: { short: 60 } },
			{ retention: "short", replay: "supported" },
			200_000,
		),
	});
	await h.tick(49_000);
	assert.equal(h.calls.length, 0);
	await h.tick(1000);
	assert.equal(h.calls.length, 1);
	assert.equal(h.calls[0].at, 50_000);
});

void test("finishing one child preserves the original deadline; finishing the last cancels it", async (t) => {
	const h = harness(t);
	outstandingWork.running.set("one", child("one"));
	outstandingWork.running.set("two", child("two"));
	h.warmer.start(h.request);
	await h.tick(200_000);
	outstandingWork.running.delete("one");
	await h.tick(70_000);
	assert.equal(h.calls.length, 1);
	outstandingWork.running.delete("two");
	await h.tick(8 * 60 * 60_000);
	assert.equal(h.calls.length, 1);
});

for (const mode of ["off", "idle"] as const) {
	void test(`${mode} mode never gains a supplemental loop`, async (t) => {
		const h = harness(t);
		h.control.mode = mode;
		outstandingWork.running.set("one", child("one"));
		h.warmer.start(h.request);
		await h.tick(8 * 60 * 60_000);
		assert.equal(h.calls.length, 0);
	});
}

void test("active or blocking parent work is left to the native warmer", async (t) => {
	const h = harness(t);
	h.control.idle = false;
	outstandingWork.running.set("one", child("one"));
	h.warmer.start(h.request);
	await h.tick(270_000);
	assert.equal(h.calls.length, 0);
	h.control.idle = true;
	outstandingWork.running.set("one", { ...child("one"), blocking: true });
	h.warmer.start({ ...h.request, cacheWrittenAt: Date.now() });
	await h.tick(270_000);
	assert.equal(h.calls.length, 0);
});

for (const usageAvailable of [true, false]) {
	void test(`child changes and refreshes retain the one-hour horizon (usage available: ${usageAvailable})`, async (t) => {
		const h = harness(t);
		outstandingWork.running.set("one", child("one"));

		const returnedUsage: Usage = usageAvailable
			? usage
			: {
					input: 0,
					output: 0,
					cacheRead: 0,
					cacheWrite: 0,
					totalTokens: 0,
					cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
				};

		h.warmer.start({
			...h.request,
			replay: async (options) => ({ ...(await h.request.replay(options)), usage: returnedUsage }),
		});

		for (let n = 0; n < 13; n++) {
			// oxlint-disable-next-line no-await-in-loop -- each refresh extends the horizon only after the previous window elapsed.
			await h.tick(270_000);
			outstandingWork.running.set("one", child("one"));
			h.warmer.reconcile();
		}

		assert.equal(h.calls.length, 13);
		assert.equal(h.calls.at(-1)?.at, 3_510_000);
		assert.equal(h.recorded.length, 13);
		assert.ok(h.recorded.every((entry) => !entry.cancelled && !entry.failed));

		for (const entry of h.recorded) assert.deepEqual(entry.usage, returnedUsage);
		await h.tick(8 * 60 * 60_000);
		assert.equal(h.calls.length, 13);
		assert.deepEqual(h.warmer.status, {
			state: "inactive",
			reason: "horizon-reached",
		});
	});
}

void test("settlement uses the captured write time, not a new interval from settlement", async (t) => {
	const h = harness(t);
	outstandingWork.running.set("one", child("one"));
	await h.tick(200_000);
	h.warmer.start(h.request);
	await h.tick(69_000);
	assert.equal(h.calls.length, 0);
	await h.tick(1000);
	assert.equal(h.calls.length, 1);
});

void test("a confirmed native refresh changes the next deadline but not the fixed horizon", async (t) => {
	const h = harness(t);
	outstandingWork.running.set("one", child("one"));
	await h.tick(300_000);
	h.warmer.start({ ...h.request, cacheWrittenAt: 270_000 });
	assert.deepEqual(h.warmer.status, {
		state: "scheduled",
		nextWarmAt: 540_000,
		expiresAt: 3_600_000,
	});
	await h.tick(240_000);
	assert.equal(h.calls.length, 1);
});

void test("a late timer or stale cache write cannot cause a full-price retry", async (t) => {
	const h = harness(t);
	outstandingWork.running.set("one", child("one"));
	h.warmer.start(h.request);
	await h.tick(286_000);
	assert.equal(h.calls.length, 0);
	assert.deepEqual(h.warmer.status, {
		state: "inactive",
		reason: "refresh-deadline-missed",
	});
	h.warmer.start(h.request);
	await h.tick(0);
	assert.equal(h.calls.length, 0);
});

for (const change of ["mode", "active", "context"] as const) {
	void test(`${change} changes invalidate a scheduled request before dispatch`, async (t) => {
		const h = harness(t);
		outstandingWork.running.set("one", child("one"));
		h.warmer.start(h.request);

		if (change === "mode") h.control.mode = "idle";

		if (change === "active") h.control.idle = false;

		if (change === "context") h.control.current = false;
		await h.tick(270_000);
		assert.equal(h.calls.length, 0);
	});
}

void test("last-child cancellation aborts a dispatched refresh; a late response is accounted but cannot restart it", async (t) => {
	const h = harness(t);
	const running = child("one");
	outstandingWork.running.set(running.id, running);
	let finish: (() => void) | undefined;

	const waiting = new Promise<void>((resolve) => {
		finish = resolve;
	});

	h.warmer.start({
		...h.request,
		replay: async (options) => {
			const result = await h.request.replay(options);
			await waiting;

			return result;
		},
	});
	await h.tick(270_000);
	assert.equal(h.calls.length, 1);
	running.abortController?.abort();
	assert.equal(h.calls[0].signal.aborted, true);
	h.warmer.cancel();
	assert.ok(finish);
	finish();
	await pump();
	assert.equal(h.recorded.length, 1, "cancellation cannot hide known spend");
	assert.equal(h.recorded[0].cancelled, true);
	await h.tick(8 * 60 * 60_000);
	assert.equal(h.calls.length, 1);
});

void test("the age deadline aborts a stuck refresh even if a child never finishes", async (t) => {
	const h = harness(t);
	outstandingWork.running.set("one", child("one"));
	let finish: (() => void) | undefined;

	const waiting = new Promise<void>((resolve) => {
		finish = resolve;
	});

	h.warmer.start({
		...h.request,
		replay: async (options) => {
			const result = await h.request.replay(options);
			await waiting;

			return result;
		},
	});
	await h.tick(270_000);
	await h.tick(3_330_000);
	assert.equal(h.calls[0].signal.aborted, true);
	assert.deepEqual(h.warmer.status, {
		state: "inactive",
		reason: "horizon-reached",
	});
	assert.ok(finish);
	finish();
	await pump();
	assert.equal(h.recorded[0].cancelled, true);
});

void test("a slow veto hook cannot dispatch after cancellation or after the pre-expiry margin", async (t) => {
	const h = harness(t);
	outstandingWork.running.set("one", child("one"));
	let finish: ((decision: "warm") => void) | undefined;

	const decision = new Promise<"warm">((resolve) => {
		finish = resolve;
	});

	h.warmer.start({ ...h.request, decide: () => decision });
	await h.tick(270_000);
	await h.tick(16_000);
	assert.ok(finish);
	finish("warm");
	await pump();
	assert.equal(h.calls.length, 0);
	assert.deepEqual(h.warmer.status, {
		state: "inactive",
		reason: "refresh-deadline-missed",
	});
	h.warmer.start({
		...h.request,
		startedAt: Date.now(),
		cacheWrittenAt: Date.now(),
		decide: async () => {
			h.warmer.cancel();

			return "warm";
		},
	});
	await h.tick(270_000);
	assert.equal(h.calls.length, 0);
});

for (const failure of [
	"veto",
	"hook-error",
	"current-error",
	"provider-error",
	"response-error",
	"usage-error",
] as const) {
	void test(`${failure} stops the supplemental path without retries`, async (t) => {
		const h = harness(t);
		outstandingWork.running.set("one", child("one"));

		const request: DelegatedWarmRequest = {
			...h.request,
			isCurrent: () => {
				if (failure === "current-error") throw new Error("extension failed");

				return true;
			},
			decide: async () => {
				if (failure === "hook-error") throw new Error("extension failed");

				return failure === "veto" ? "stop" : "warm";
			},
			replay: async (options) => {
				const response = await h.request.replay(options);

				if (failure === "provider-error") throw new Error("network failed");

				return failure === "response-error" ? { ...response, stopReason: "error" } : response;
			},
			recordUsage: (entry) => {
				if (failure === "usage-error") throw new Error("storage failed");
				h.request.recordUsage(entry);
			},
		};

		h.warmer.start(request);
		await h.tick(270_000);

		const expected = ["veto", "hook-error", "current-error"].includes(failure) ? 0 : 1;

		assert.equal(h.calls.length, expected);
		await h.tick(8 * 60 * 60_000);
		assert.equal(h.calls.length, expected);
		assert.equal(h.warmer.status.state, "inactive");
	});
}

void test("a late old generation cannot cancel or reschedule a replacement request", async (t) => {
	const h = harness(t);
	outstandingWork.running.set("one", child("one"));
	let finish: (() => void) | undefined;

	const waiting = new Promise<void>((resolve) => {
		finish = resolve;
	});

	h.warmer.start({
		...h.request,
		replay: async (options) => {
			const result = await h.request.replay(options);
			await waiting;

			return result;
		},
	});
	await h.tick(270_000);
	h.warmer.start({
		...h.request,
		startedAt: Date.now(),
		cacheWrittenAt: Date.now(),
	});
	assert.ok(finish);
	finish();
	await pump();
	await h.tick(270_000);
	assert.equal(h.calls.length, 2);
	assert.equal(h.recorded.length, 2);
	assert.equal(h.recorded[0].cancelled, true);
	assert.equal(h.recorded[1].cancelled, false);
});

void test("a request with unordered or future timestamps is rejected as invalid-request-time", async (t) => {
	const h = harness(t);
	outstandingWork.running.set("one", child("one"));

	// A cache write that has not happened yet cannot be refreshed.
	h.warmer.start({ ...h.request, cacheWrittenAt: 1000 });
	assert.deepEqual(h.warmer.status, { state: "inactive", reason: "invalid-request-time" });

	// A parent request that started after its own cache write is impossible history.
	h.warmer.start({ ...h.request, startedAt: 2000, cacheWrittenAt: 1000 });
	assert.deepEqual(h.warmer.status, { state: "inactive", reason: "invalid-request-time" });

	await h.tick(8 * 60 * 60_000);
	assert.equal(h.calls.length, 0);
	assert.equal(h.recorded.length, 0);
});
