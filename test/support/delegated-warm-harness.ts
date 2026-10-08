import assert from "node:assert/strict";
import type { TestContext } from "node:test";
import type { Api, Model, Usage } from "@earendil-works/pi-ai";
import { createCacheWarmPlanner } from "../../src/runtime/cache-warming-policy.ts";
import { loadNativeCacheSupport } from "../../src/runtime/cache-warming-runtime.ts";
import {
	DelegatedCacheWarmer,
	type DelegatedWarmRequest,
	type DelegatedWarmUsage,
} from "../../src/runtime/delegated-cache-warmer.ts";
import { outstandingWork } from "../../src/runtime/outstanding-work.ts";
import type { RunningSubagent } from "../../src/types.ts";

const compatibility = loadNativeCacheSupport();

assert.ok(compatibility.kind === "supported", "the test SDK must support native cache policy reuse");

const planDelegatedCacheWarm = createCacheWarmPlanner(compatibility.native);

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

/** cacheWrite high enough that the horizon, not one missCost, ends the run. */
const wideBudgetModel: Model<Api> = { ...model, cost: { ...model.cost, cacheWrite: 10 } };

/** cacheWrite low enough that one warm spends over half the wait's missCost budget. */
const tightBudgetModel: Model<Api> = { ...model, cost: { ...model.cost, cacheWrite: 1.3 } };

/** cacheWrite low enough that one warm plus one known $0.20 charge exceeds the budget. */
const midBudgetModel: Model<Api> = { ...model, cost: { ...model.cost, cacheWrite: 1.75 } };

const shortPlan = (costModel: Model<Api>) =>
	planDelegatedCacheWarm(costModel, { retention: "short", replay: "supported" }, 200_000);

const zeroUsage: Usage = {
	input: 0,
	output: 0,
	cacheRead: 0,
	cacheWrite: 0,
	totalTokens: 0,
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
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

async function pump(): Promise<void> {
	for (let i = 0; i < 4; i++) {
		// oxlint-disable-next-line no-await-in-loop -- settle: each immediate must drain before the next so queued timers observe the flush.
		await new Promise<void>((resolve) => setImmediate(resolve));
	}
}

/** The warmer's mutable control knobs for one harness. */
interface WarmerControl {
	mode: "off" | "streaming" | "idle";
	idle: boolean;
	current: boolean;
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
		captureId: Symbol("delegated cache warm capture"),
		startedAt: 0,
		cacheWrittenAt: 0,
		plan: shortPlan(model),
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

/** One settled parent's warmer harness shared by the scheduling and budget suites. */
export {
	child,
	harness,
	midBudgetModel,
	model,
	planDelegatedCacheWarm,
	pump,
	shortPlan,
	tightBudgetModel,
	usage,
	wideBudgetModel,
	zeroUsage,
};
