// oxlint-disable-next-line import/no-unassigned-import -- side-effect-only: the test baseline (environment reset)
import "../support/index.ts";
import assert from "node:assert/strict";
import { test } from "node:test";
import type { DelegatedWarmRequest } from "../../src/runtime/delegated-cache-warmer.ts";
import { outstandingWork } from "../../src/runtime/outstanding-work.ts";
import {
	child,
	harness,
	midBudgetModel,
	model,
	pump,
	shortPlan,
	tightBudgetModel,
	usage,
	zeroUsage,
} from "../support/delegated-warm-harness.ts";

void test("a wait stops warming once recorded spend plus the next estimate exceeds one missCost", async (t) => {
	const h = harness(t);
	outstandingWork.running.set("one", child("one"));
	h.warmer.start(h.request);

	for (let n = 0; n < 12; n++) {
		// oxlint-disable-next-line no-await-in-loop -- each budget-gated cycle needs the previous replay's recorded charge.
		await h.tick(270_000);
	}

	assert.equal(h.calls.length, 11);
	assert.equal(h.calls.at(-1)?.at, 2_970_000);
	assert.equal(h.recorded.length, 11);
	assert.deepEqual(h.warmer.status, {
		state: "inactive",
		reason: "budget-reached",
	});
	await h.tick(8 * 60 * 60_000);
	assert.equal(h.calls.length, 11, "the spent budget ends the wait; warming never resumes");
});

void test("the wait budget survives re-arm of the same capture; a new request resets it", async (t) => {
	const h = harness(t);
	outstandingWork.running.set("one", child("one"));

	const request: DelegatedWarmRequest = {
		...h.request,
		plan: shortPlan(tightBudgetModel),
	};

	h.warmer.start(request);
	await h.tick(270_000);
	assert.equal(h.calls.length, 1, "the only affordable warm ran");
	assert.deepEqual(h.warmer.status, { state: "inactive", reason: "budget-reached" });
	h.control.idle = false;
	h.warmer.reconcile();
	h.control.idle = true;
	h.warmer.start(request);
	assert.deepEqual(
		h.warmer.status,
		{ state: "inactive", reason: "budget-reached" },
		"re-arming the same capture may not reset its budget",
	);
	await h.tick(8 * 60 * 60_000);
	assert.equal(h.calls.length, 1);

	const now = Date.now();
	h.warmer.start({ ...h.request, captureId: Symbol("later capture"), startedAt: now, cacheWrittenAt: now });
	assert.deepEqual(h.warmer.status, {
		state: "scheduled",
		nextWarmAt: now + 270_000,
		expiresAt: now + 3_600_000,
	});
	await h.tick(270_000);
	assert.equal(h.calls.length, 2, "a new real parent request starts a fresh wait budget");
	assert.equal(h.calls[1].at, now + 270_000);
});

void test("a late charged response is accounted and cannot rearm past the wait budget", async (t) => {
	const h = harness(t);
	outstandingWork.running.set("one", child("one"));
	let finish: (() => void) | undefined;

	const waiting = new Promise<void>((resolve) => {
		finish = resolve;
	});

	const request: DelegatedWarmRequest = {
		...h.request,
		plan: shortPlan(tightBudgetModel),
		replay: async (options) => {
			const result = await h.request.replay(options);
			await waiting;

			return result;
		},
	};

	h.warmer.start(request);
	await h.tick(270_000);
	assert.equal(h.calls.length, 1);
	h.control.idle = false;
	h.warmer.reconcile();
	assert.equal(h.calls[0].signal.aborted, true);
	h.control.idle = true;
	assert.ok(finish);
	finish();
	await pump();
	assert.equal(h.recorded.length, 1, "cancellation cannot hide the charge");
	assert.equal(h.recorded[0].cancelled, true);
	h.warmer.start(request);
	assert.deepEqual(h.warmer.status, { state: "inactive", reason: "budget-reached" });
	await h.tick(8 * 60 * 60_000);
	assert.equal(h.calls.length, 1);
});

void test("an actual charge above the estimate overshoots the budget once and then stops", async (t) => {
	const h = harness(t);
	outstandingWork.running.set("one", child("one"));
	h.warmer.start({
		...h.request,
		replay: async (options) => {
			const result = await h.request.replay(options);

			return { ...result, usage: { ...usage, cost: { ...usage.cost, total: 1.2 } } };
		},
	});
	await h.tick(270_000);
	assert.equal(h.calls.length, 1, "the estimate fit the budget; the actual charge did not");
	assert.equal(h.recorded[0].usage.cost.total, 1.2);
	assert.deepEqual(h.warmer.status, { state: "inactive", reason: "budget-reached" });
	await h.tick(8 * 60 * 60_000);
	assert.equal(h.calls.length, 1, "the overshoot stops the wait; it is not repeated");
});

void test("an unresolved replay reserves its estimate across cancellation", async (t) => {
	const h = harness(t);
	outstandingWork.running.set("one", child("one"));
	let finish: (() => void) | undefined;

	const waiting = new Promise<void>((resolve) => {
		finish = resolve;
	});

	const request: DelegatedWarmRequest = {
		...h.request,
		plan: shortPlan(tightBudgetModel),
		replay: async (options) => {
			const result = await h.request.replay(options);
			await waiting;

			return result;
		},
	};

	h.warmer.start(request);
	await h.tick(270_000);
	assert.equal(h.calls.length, 1);
	h.control.idle = false;
	h.warmer.reconcile();
	h.control.idle = true;
	h.warmer.start(request);
	await h.tick(0);
	assert.equal(h.calls.length, 1, "the reserved estimate refuses an overlapping second dispatch");
	assert.deepEqual(h.warmer.status, { state: "inactive", reason: "budget-reached" });
	assert.ok(finish);
	finish();
	await pump();
	assert.equal(h.recorded.length, 1, "the unresolved replay is still accounted when it settles");
	assert.equal(h.recorded[0].cancelled, true);
	await h.tick(8 * 60 * 60_000);
	assert.equal(h.calls.length, 1);
});

for (const free of [false, true]) {
	void test(`a re-armed wait parks behind its unresolved ${free ? "zero-priced" : "priced"} replay and warms after it settles`, async (t) => {
		const h = harness(t);
		outstandingWork.running.set("one", child("one"));
		let finish: (() => void) | undefined;

		const waiting = new Promise<void>((resolve) => {
			finish = resolve;
		});

		let decideCalls = 0;

		const request: DelegatedWarmRequest = {
			...h.request,
			plan: free ? shortPlan({ ...model, cost: { ...model.cost, cacheRead: 0, output: 0 } }) : h.request.plan,
			decide: async () => {
				decideCalls++;

				return "warm";
			},
			replay: async (options) => {
				const result = await h.request.replay(options);
				await waiting;

				return result;
			},
		};

		h.warmer.start(request);
		await h.tick(270_000);
		h.control.idle = false;
		h.warmer.reconcile();
		h.control.idle = true;
		h.warmer.start(request);
		await h.tick(0);
		assert.equal(h.calls.length, 1, "no second replay while the first is unresolved");
		assert.equal(decideCalls, 1, "the parked re-arm does not ask for another decision yet");
		assert.ok(finish);
		finish();
		await pump();
		assert.deepEqual(h.warmer.status, {
			state: "scheduled",
			nextWarmAt: 540_000,
			expiresAt: 3_600_000,
		});
		await h.tick(270_000);
		assert.equal(h.calls.length, 2);
		assert.equal(h.calls[1].at, 540_000, "the wait resumes on the reconciled window");
		assert.equal(decideCalls, 2);
	});
}

void test("a late charge landing while a re-armed wait waits stops its dispatch", async (t) => {
	const h = harness(t);
	outstandingWork.running.set("one", child("one"));
	let finishWarm: (() => void) | undefined;

	const warm1 = new Promise<void>((resolve) => {
		finishWarm = resolve;
	});

	const request: DelegatedWarmRequest = {
		...h.request,
		plan: shortPlan(midBudgetModel),
		replay: async (options) => {
			const result = await h.request.replay(options);

			if (h.calls.length === 1) await warm1;

			return { ...result, usage: { ...usage, cost: { ...usage.cost, total: 0.2 } } };
		},
	};

	h.warmer.start(request);
	await h.tick(270_000);
	assert.equal(h.calls.length, 1);
	h.control.idle = false;
	h.warmer.reconcile();
	h.control.idle = true;
	h.warmer.start(request);
	await h.tick(5_000);
	assert.equal(h.calls.length, 1, "the re-armed wait waits behind the unresolved first replay");
	assert.ok(finishWarm);
	finishWarm();
	await pump();
	await h.tick(265_000);
	assert.equal(h.calls.length, 1, "the known $0.20 charge stops the wait before any second dispatch");
	assert.deepEqual(h.warmer.status, { state: "inactive", reason: "budget-reached" });
	await h.tick(8 * 60 * 60_000);
	assert.equal(h.calls.length, 1);
});

void test("an all-zero usage response charges the estimate but keeps the returned receipt", async (t) => {
	const h = harness(t);
	outstandingWork.running.set("one", child("one"));

	const request: DelegatedWarmRequest = {
		...h.request,
		plan: shortPlan(tightBudgetModel),
		replay: async (options) => {
			const result = await h.request.replay(options);

			return { ...result, usage: zeroUsage };
		},
	};

	h.warmer.start(request);
	await h.tick(270_000);
	assert.equal(h.calls.length, 1);
	assert.equal(h.recorded[0].usage.cost.total, 0, "the receipt keeps the provider's returned usage");
	assert.deepEqual(
		h.warmer.status,
		{ state: "inactive", reason: "budget-reached" },
		"missing usage is charged as the estimate, not as free",
	);
	await h.tick(8 * 60 * 60_000);
	assert.equal(h.calls.length, 1);
});

for (const rearmDelay of [0, 40_000]) {
	void test(`a late successful replay reconciles a replacement re-armed ${rearmDelay === 0 ? "before" : "after"} the original expiry`, async (t) => {
		const h = harness(t);
		outstandingWork.running.set("one", child("one"));
		let finishWarm: (() => void) | undefined;

		const warm1 = new Promise<void>((resolve) => {
			finishWarm = resolve;
		});

		const request: DelegatedWarmRequest = {
			...h.request,
			replay: async (options) => {
				const result = await h.request.replay(options);

				if (h.calls.length === 1) await warm1;

				return result;
			},
		};

		h.warmer.start(request);
		await h.tick(270_000);
		h.control.idle = false;
		h.warmer.reconcile();
		await h.tick(rearmDelay);
		h.control.idle = true;
		h.warmer.start(request);
		await h.tick(0);
		await h.tick(40_000 - rearmDelay);
		assert.equal(h.calls.length, 1, "the replacement waits behind the unresolved replay");
		assert.ok(finishWarm);
		finishWarm();
		await pump();
		assert.deepEqual(h.warmer.status, {
			state: "scheduled",
			nextWarmAt: 540_000,
			expiresAt: 3_600_000,
		});
		await h.tick(230_000);
		assert.equal(h.calls.length, 2);
		assert.equal(h.calls[1].at, 540_000, "the replacement warms on the reconciled window, not the stale expiry");
	});
}

void test("a distinct capture with an identical timestamp gets its own budget", async (t) => {
	const h = harness(t);
	outstandingWork.running.set("one", child("one"));
	h.warmer.start({ ...h.request, plan: shortPlan(tightBudgetModel) });
	await h.tick(270_000);
	assert.equal(h.calls.length, 1);
	assert.deepEqual(h.warmer.status, { state: "inactive", reason: "budget-reached" });

	const distinct: DelegatedWarmRequest = {
		...h.request,
		plan: shortPlan(tightBudgetModel),
		captureId: Symbol("second capture"),
		cacheWrittenAt: 270_000,
	};

	h.warmer.start(distinct);
	assert.deepEqual(h.warmer.status, {
		state: "scheduled",
		nextWarmAt: 540_000,
		expiresAt: 3_600_000,
	});
	await h.tick(270_000);
	assert.equal(h.calls.length, 2, "identity is the capture, never the timestamp");
	assert.equal(h.calls[1].at, 540_000);
});

void test("a warm priced exactly at one missCost is still admitted", async (t) => {
	const h = harness(t);
	outstandingWork.running.set("one", child("one"));

	// "Stays within one missCost" is inclusive at the bound: a wait whose next
	// warm is estimated at exactly the whole miss budget still warms once.
	h.warmer.start({
		...h.request,
		plan: { kind: "eligible", ttlMs: 300_000, intervalMs: 270_000, warmCost: 1, missCost: 1, expectedSavings: 0 },
	});
	assert.deepEqual(h.warmer.status, { state: "scheduled", nextWarmAt: 270_000, expiresAt: 3_600_000 });
	await h.tick(270_000);
	assert.equal(h.calls.length, 1);
	assert.deepEqual(
		h.warmer.status,
		{ state: "inactive", reason: "budget-reached" },
		"the settled actual charge pushes the next estimate over the bound",
	);
});

void test("a one-token response is reported usage priced at its returned cost, not the estimate", async (t) => {
	const h = harness(t);
	outstandingWork.running.set("one", child("one"));

	const request: DelegatedWarmRequest = {
		...h.request,
		plan: shortPlan(tightBudgetModel),
		replay: async (options) => {
			const result = await h.request.replay(options);

			return {
				...result,
				usage: {
					input: 0,
					output: 1,
					cacheRead: 0,
					cacheWrite: 0,
					totalTokens: 1,
					cost: { input: 0, output: 0.000025, cacheRead: 0, cacheWrite: 0, total: 0.000025 },
				},
			};
		},
	};

	h.warmer.start(request);
	await h.tick(270_000);
	assert.equal(h.calls.length, 1);
	assert.equal(h.recorded[0].usage.cost.total, 0.000025, "the receipt keeps the returned cost");
	assert.deepEqual(
		h.warmer.status,
		{ state: "scheduled", nextWarmAt: 540_000, expiresAt: 3_600_000 },
		"any positive counter is usage evidence, so the tiny actual charge keeps the wait affordable",
	);
	await h.tick(270_000);
	assert.equal(h.calls.length, 2, "the wait continues on the tiny actual charge");
});

void test("a replay that settles after the replacement's window catches up immediately at the next warm time", async (t) => {
	const h = harness(t);
	outstandingWork.running.set("one", child("one"));
	let finishWarm: (() => void) | undefined;

	const warm1 = new Promise<void>((resolve) => {
		finishWarm = resolve;
	});

	const request: DelegatedWarmRequest = {
		...h.request,
		replay: async (options) => {
			const result = await h.request.replay(options);
			await warm1;

			return result;
		},
	};

	h.warmer.start(request);
	await h.tick(270_000);
	h.control.idle = false;
	h.warmer.reconcile();
	h.control.idle = true;
	await h.tick(10_000);
	h.warmer.start(request);
	assert.deepEqual(
		h.warmer.status,
		{ state: "scheduled", nextWarmAt: 270_000, expiresAt: 3_600_000 },
		"the replacement parks behind the unresolved replay at its own anchored window",
	);
	await h.tick(270_000);
	assert.equal(h.calls.length, 1, "the replacement waits behind the unresolved replay");
	assert.ok(finishWarm);
	finishWarm();
	await pump();
	await h.tick(0);
	assert.equal(h.calls.length, 2, "the reconciled window is already due, so the catch-up dispatch fires at once");
	assert.equal(h.calls[1].at, 550_000, "the catch-up dispatch happens at the settle moment, not a second later");
});

void test("a republished capture with a fresher write continues the same wait's budget", async (t) => {
	const h = harness(t);
	outstandingWork.running.set("one", child("one"));

	const request: DelegatedWarmRequest = { ...h.request, plan: shortPlan(tightBudgetModel) };

	h.warmer.start(request);
	await h.tick(270_000);
	assert.deepEqual(h.warmer.status, { state: "inactive", reason: "budget-reached" });

	// The provider republishes the same capture after a confirmed native refresh.
	h.warmer.start({ ...request, cacheWrittenAt: 270_000 });
	assert.deepEqual(
		h.warmer.status,
		{ state: "inactive", reason: "budget-reached" },
		"the republished capture is the same wait, not a fresh budget",
	);
	await h.tick(8 * 60 * 60_000);
	assert.equal(h.calls.length, 1);
});

void test("a rejected replay keeps its estimated exposure against the budget", async (t) => {
	const h = harness(t);
	outstandingWork.running.set("one", child("one"));

	const request: DelegatedWarmRequest = {
		...h.request,
		plan: shortPlan(tightBudgetModel),
		replay: async (options) => {
			h.calls.push({ at: Date.now(), ...options });
			throw new Error("network failed");
		},
	};

	h.warmer.start(request);
	await h.tick(270_000);
	assert.equal(h.calls.length, 1);
	assert.deepEqual(h.warmer.status, { state: "inactive", reason: "replay-failed" });
	h.control.idle = false;
	h.warmer.reconcile();
	h.control.idle = true;
	h.warmer.start(request);
	assert.deepEqual(
		h.warmer.status,
		{ state: "inactive", reason: "budget-reached" },
		"an unknowable charge is reserved, not silently freed",
	);
	await h.tick(8 * 60 * 60_000);
	assert.equal(h.calls.length, 1);
});

for (const reason of [
	"operator-cancel",
	"parent-active",
	"no-owned-work",
	"horizon-reached",
	"failed-response",
	"expired-success",
] as const) {
	void test(`a replay parked beyond the old expiry still stops for ${reason}`, async (t) => {
		const h = harness(t);
		outstandingWork.running.set("one", child("one"));
		let finish: (() => void) | undefined;

		const pending = new Promise<void>((resolve) => {
			finish = resolve;
		});

		const request: DelegatedWarmRequest = {
			...h.request,
			replay: async (options) => {
				const response = await h.request.replay(options);
				await pending;

				return reason === "failed-response" ? { ...response, stopReason: "error" } : response;
			},
		};

		h.warmer.start(request);
		await h.tick(270_000);
		h.warmer.cancel("parent-active");
		h.warmer.start(request);
		await h.tick(40_000);
		assert.equal(h.warmer.status.state, "scheduled", "expiry must not discard the pending replacement");

		switch (reason) {
			case "operator-cancel":
				h.warmer.cancel(reason);
				break;
			case "parent-active":
				h.control.idle = false;
				h.warmer.reconcile();
				break;
			case "no-owned-work":
				outstandingWork.running.clear();
				break;
			case "horizon-reached":
				await h.tick(3_290_000);
				break;
			case "expired-success":
				await h.tick(260_000);
				break;
			case "failed-response":
				break;
		}

		assert.ok(finish);
		finish();
		await pump();
		await h.tick(1000);
		assert.deepEqual(h.warmer.status, {
			state: "inactive",
			reason: reason === "failed-response" || reason === "expired-success" ? "refresh-deadline-missed" : reason,
		});
		assert.equal(h.recorded.length, 1, "the late receipt is still recorded");
		await h.tick(8 * 60 * 60_000);
		assert.equal(h.calls.length, 1, "settlement must not revive a stopped wait or dispatch against expired cache");
	});
}
