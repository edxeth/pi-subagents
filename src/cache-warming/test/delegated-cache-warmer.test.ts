// oxlint-disable-next-line import/no-unassigned-import -- side-effect-only: the test baseline (environment reset)
import "../../../test/support/index.ts";
import assert from "node:assert/strict";
import { test } from "node:test";
import type { Usage } from "@earendil-works/pi-ai";
import type { CacheWarmClock, DelegatedWarmRequest } from "../delegated-cache-warmer.ts";
import { DelegatedCacheWarmer } from "../delegated-cache-warmer.ts";
import { outstandingWork } from "../../child-run/outstanding-work.ts";
import {
	child,
	harness,
	model,
	planDelegatedCacheWarm,
	pump,
	shortPlan,
	usage,
	wideBudgetModel,
} from "../../../test/support/delegated-warm-harness.ts";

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
		plan: planDelegatedCacheWarm({ ...model, promptCache: { short: 60 } }, { retention: "short" }, 200_000),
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
			plan: planDelegatedCacheWarm(wideBudgetModel, { retention: "short" }, 200_000),
			replay: async (signal) => ({ ...(await h.request.replay(signal)), usage: returnedUsage }),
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

void test("a stale re-arm inside the declared cache lifetime catches up immediately", async (t) => {
	const h = harness(t);
	outstandingWork.running.set("one", child("one"));
	await h.tick(286_000);
	h.warmer.start(h.request);
	await h.tick(0);
	assert.equal(h.calls.length, 1);
	assert.equal(h.calls[0].at, 286_000);
	assert.equal(h.recorded.length, 1);
	assert.equal(h.recorded[0].cancelled, false);
	assert.deepEqual(h.warmer.status, {
		state: "scheduled",
		nextWarmAt: 556_000,
		expiresAt: 3_600_000,
	});
	await h.tick(270_000);
	assert.equal(h.calls.length, 2);
	assert.equal(h.calls[1].at, 556_000, "the next warm is anchored to the actual catch-up attempt");
});

void test("re-arming at or after the declared expiry never dispatches a warm", async (t) => {
	const h = harness(t);
	outstandingWork.running.set("one", child("one"));
	await h.tick(300_000);
	h.warmer.start(h.request);
	await h.tick(0);
	assert.equal(h.calls.length, 0);
	assert.deepEqual(h.warmer.status, {
		state: "inactive",
		reason: "refresh-deadline-missed",
	});
	await h.tick(8 * 60 * 60_000);
	assert.equal(h.calls.length, 0);
});

void test("a re-armed wait resumes from its last successful replay, not the stale capture write", async (t) => {
	const h = harness(t);
	outstandingWork.running.set("one", child("one"));
	h.warmer.start(h.request);
	await h.tick(270_000);
	assert.equal(h.calls.length, 1);
	h.control.idle = false;
	h.warmer.reconcile();
	assert.deepEqual(h.warmer.status, { state: "inactive", reason: "parent-active" });
	h.control.idle = true;
	await h.tick(130_000);
	h.warmer.start(h.request);
	assert.deepEqual(h.warmer.status, {
		state: "scheduled",
		nextWarmAt: 540_000,
		expiresAt: 3_600_000,
	});
	await h.tick(140_000);
	assert.equal(h.calls.length, 2);
	assert.equal(h.calls[1].at, 540_000);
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
		replay: async (signal) => {
			const result = await h.request.replay(signal);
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
		replay: async (signal) => {
			const result = await h.request.replay(signal);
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

for (const [delay, dispatches] of [
	[26_000, true],
	[30_000, false],
] as const) {
	void test(`a warming decision delayed ${(delay / 1000).toFixed(0)}s ${dispatches ? "still dispatches inside the cache lifetime" : "cannot dispatch after cache expiry"}`, async (t) => {
		const h = harness(t);
		outstandingWork.running.set("one", child("one"));
		let finish: ((decision: "warm") => void) | undefined;

		const decision = new Promise<"warm">((resolve) => {
			finish = resolve;
		});

		h.warmer.start({ ...h.request, decide: () => decision });
		await h.tick(270_000);
		assert.equal(h.warmer.status.state, "refreshing");
		await h.tick(delay);
		assert.ok(finish);
		finish("warm");
		await pump();

		if (dispatches) {
			assert.equal(h.calls.length, 1);
			assert.equal(h.calls[0].at, 296_000);
			assert.deepEqual(h.warmer.status, {
				state: "scheduled",
				nextWarmAt: 566_000,
				expiresAt: 3_600_000,
			});
		} else {
			assert.equal(h.calls.length, 0);
			assert.deepEqual(h.warmer.status, {
				state: "inactive",
				reason: "refresh-deadline-missed",
			});
		}
	});
}

void test("a decision that cancels its own run cannot dispatch afterwards", async (t) => {
	const h = harness(t);
	outstandingWork.running.set("one", child("one"));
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
			replay: async (signal) => {
				const response = await h.request.replay(signal);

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
		replay: async (signal) => {
			const result = await h.request.replay(signal);
			await waiting;

			return result;
		},
	});
	await h.tick(270_000);
	h.warmer.start({
		...h.request,
		captureId: Symbol("replacement capture"),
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

for (const failure of ["error response", "rejection"] as const) {
	void test(`a wait parked behind an unresolved replay warms as soon as that replay ends in ${failure === "rejection" ? "a rejection" : "an error response"}`, async (t) => {
		const h = harness(t);
		outstandingWork.running.set("one", child("one"));
		let finish: (() => void) | undefined;

		const pending = new Promise<void>((resolve) => {
			finish = resolve;
		});

		const request: DelegatedWarmRequest = {
			...h.request,
			replay: async (signal) => {
				const response = await h.request.replay(signal);

				if (h.calls.length > 1) return response;
				await pending;

				if (failure === "rejection") throw new Error("network failed");

				return { ...response, stopReason: "error" };
			},
		};

		h.warmer.start(request);
		await h.tick(270_000);
		h.warmer.cancel("parent-active");
		h.warmer.start(request);
		await h.tick(10_000);
		assert.equal(h.calls.length, 1, "no second replay while the first is unresolved");
		assert.ok(finish);
		finish();
		await pump();
		await h.tick(0);
		assert.deepEqual(
			h.calls.map((call) => call.at),
			[270_000, 280_000],
		);
	});
}

void test("the horizon ends a late-settled wait at startedAt plus one hour even when settled late", async (t) => {
	const h = harness(t);
	outstandingWork.running.set("one", child("one"));
	let finish: (() => void) | undefined;

	const waiting = new Promise<void>((resolve) => {
		finish = resolve;
	});

	await h.tick(200_000);
	h.warmer.start({
		...h.request,
		replay: async (signal) => {
			const result = await h.request.replay(signal);
			await waiting;

			return result;
		},
	});
	await h.tick(70_000);
	assert.equal(h.calls.length, 1);

	await h.tick(3_530_000);
	assert.equal(h.calls[0].signal.aborted, true);
	assert.deepEqual(h.warmer.status, { state: "inactive", reason: "horizon-reached" });
	assert.ok(finish);
	finish();
	await pump();
	assert.equal(h.recorded[0].cancelled, true);
});

void test("a backward clock step during the warming decision defers the dispatch to its scheduled time", async (t) => {
	outstandingWork.running.set("one", child("one"));
	t.after(() => outstandingWork.running.clear());
	let now = 0;

	const timers: Array<{ at: number; fire: () => void; cancelled: boolean }> = [];

	const clock: CacheWarmClock = {
		now: () => now,
		after: (delayMs, callback) => {
			const timer = { at: now + delayMs, fire: callback, cancelled: false };
			timers.push(timer);

			return () => {
				timer.cancelled = true;
			};
		},
	};

	const warmer = new DelegatedCacheWarmer(
		{
			getMode: () => "streaming",
			isIdle: () => true,
		},
		clock,
	);

	const calls: number[] = [];
	let firstDecision = true;

	const request: DelegatedWarmRequest = {
		captureId: Symbol("backward clock capture"),
		startedAt: 0,
		cacheWrittenAt: 0,
		plan: shortPlan(model),
		isCurrent: () => true,
		decide: async () => {
			if (firstDecision) {
				firstDecision = false;
				now = 200_000;
			}

			return "warm";
		},
		replay: async () => {
			calls.push(now);

			return { provider: "offline", model: "offline", stopReason: "stop", usage };
		},
		recordUsage: () => {},
	};

	warmer.start(request);
	assert.deepEqual(warmer.status, { state: "scheduled", nextWarmAt: 270_000, expiresAt: 3_600_000 });

	const refresh = timers.find((timer) => timer.at === 270_000 && !timer.cancelled);
	assert.ok(refresh);
	now = 270_000;
	refresh.fire();
	await pump();
	assert.equal(calls.length, 0, "no dispatch while the clock reads before the scheduled time");
	assert.deepEqual(warmer.status, { state: "scheduled", nextWarmAt: 270_000, expiresAt: 3_600_000 });

	const retry = timers.find((timer) => timer.at === 270_000 && !timer.cancelled && timer !== refresh);
	assert.ok(retry, "the deferred dispatch re-arms for the scheduled time");
	now = 270_000;
	retry.fire();
	await pump();
	assert.deepEqual(calls, [270_000], "the warm dispatches once the clock reaches the scheduled time");
	assert.equal(warmer.status.state, "scheduled");
	warmer.cancel();
});

void test("a request with unordered or future timestamps is rejected as invalid-request-time", async (t) => {
	const h = harness(t);
	outstandingWork.running.set("one", child("one"));

	h.warmer.start({ ...h.request, cacheWrittenAt: 1000 });
	assert.deepEqual(h.warmer.status, { state: "inactive", reason: "invalid-request-time" });

	h.warmer.start({ ...h.request, startedAt: 2000, cacheWrittenAt: 1000 });
	assert.deepEqual(h.warmer.status, { state: "inactive", reason: "invalid-request-time" });

	await h.tick(8 * 60 * 60_000);
	assert.equal(h.calls.length, 0);
	assert.equal(h.recorded.length, 0);
});
