import type { AssistantMessage, Usage } from "@earendil-works/pi-ai";
import { subscribeReportingWork } from "../child-run/durable-turn.ts";
import { delegatedWorkCount } from "../child-run/outstanding-work.ts";
import { runningJobCount } from "../jobs/background-jobs.ts";
import { traceSubagentLaunch } from "../launch/process/trace.ts";
import type { CacheWarmPlan, EligibleCacheWarmPlan } from "./cache-warming-policy.ts";
import { type DelegatedWarmUsage, reportsTokens } from "./cache-warming-usage.ts";

const MAX_DELEGATED_WARMING_AGE_MS = 60 * 60_000;

export interface DelegatedWarmRequest {
	readonly captureId: symbol;
	readonly startedAt: number;
	readonly cacheWrittenAt: number;
	readonly plan: CacheWarmPlan;
	isCurrent(): boolean;
	decide(plan: EligibleCacheWarmPlan): Promise<"warm" | "stop">;
	replay(
		signal: AbortSignal,
	): Promise<Pick<AssistantMessage, "provider" | "model" | "responseModel" | "usage" | "stopReason">>;
	recordUsage(entry: DelegatedWarmUsage): void;
}

export interface DelegatedWarmOwner {
	getMode(): "off" | "streaming" | "idle";
	isIdle(): boolean;
}

export interface CacheWarmClock {
	now(): number;
	after(delayMs: number, callback: () => void): () => void;
}

type DelegatedWarmStatus =
	| { readonly state: "inactive"; readonly reason: string }
	| {
			readonly state: "scheduled" | "refreshing";
			readonly nextWarmAt: number;
			readonly expiresAt: number;
	  };

const systemClock: CacheWarmClock = {
	now: () => Date.now(),
	after: (delayMs, callback) => {
		const timer = setTimeout(callback, delayMs);
		timer.unref?.();

		return () => clearTimeout(timer);
	},
};

interface WaitLedger {
	readonly captureId: symbol;
	spentUsd: number;
	pendingUsd?: number;
	lastWarmAttemptAt?: number;
}

interface WarmRun {
	readonly request: DelegatedWarmRequest;
	readonly plan: EligibleCacheWarmPlan;
	readonly wait: WaitLedger;
	readonly controller: AbortController;
	readonly expiresAt: number;
	nextWarmAt: number;
	cacheExpiresAt: number;
	refreshing: boolean;
	timer?: () => void;
	expiryTimer?: () => void;
	unsubscribe?: () => void;
}

export function waitedWorkCount() {
	return delegatedWorkCount() + runningJobCount();
}

function warmTimesValid(request: DelegatedWarmRequest, now: number) {
	return (
		Number.isFinite(request.startedAt) &&
		Number.isFinite(request.cacheWrittenAt) &&
		request.startedAt <= request.cacheWrittenAt &&
		request.cacheWrittenAt <= now
	);
}

function replayCharge(plan: EligibleCacheWarmPlan, usage: Usage) {
	const total = usage.cost?.total;

	return reportsTokens(usage) && Number.isFinite(total) ? total : plan.warmCost;
}

export class DelegatedCacheWarmer {
	private owner: DelegatedWarmOwner;
	private clock: CacheWarmClock;
	private run?: WarmRun;
	private wait?: WaitLedger;
	private inactiveReason = "no-request";

	constructor(owner: DelegatedWarmOwner, clock: CacheWarmClock = systemClock) {
		this.owner = owner;
		this.clock = clock;
	}

	get status() {
		const { run } = this;

		if (!run) return { state: "inactive", reason: this.inactiveReason } satisfies DelegatedWarmStatus;

		return {
			state: run.refreshing ? "refreshing" : "scheduled",
			nextWarmAt: run.nextWarmAt,
			expiresAt: run.expiresAt,
		} satisfies DelegatedWarmStatus;
	}

	start(request: DelegatedWarmRequest) {
		if (this.run?.request === request) {
			this.reconcile();

			return;
		}

		this.cancel("replaced");

		const { plan } = request;
		const now = this.clock.now();

		if (plan.kind === "ineligible") {
			this.cancel(plan.reason);

			return;
		}

		if (!warmTimesValid(request, now)) {
			this.cancel("invalid-request-time");

			return;
		}

		if (this.wait?.captureId !== request.captureId) this.wait = { captureId: request.captureId, spentUsd: 0 };

		const run: WarmRun = {
			request,
			plan,
			wait: this.wait,
			controller: new AbortController(),
			expiresAt: request.startedAt + MAX_DELEGATED_WARMING_AGE_MS,
			nextWarmAt: 0,
			cacheExpiresAt: 0,
			refreshing: false,
		};

		this.run = run;

		if (!this.valid(run)) return;
		run.unsubscribe = subscribeReportingWork(() => this.reconcile());
		this.schedule(run, Math.max(request.cacheWrittenAt, run.wait.lastWarmAttemptAt ?? request.cacheWrittenAt));

		if (this.run === run) run.expiryTimer = this.clock.after(run.expiresAt - now, () => this.cancel("horizon-reached"));
	}

	reconcile() {
		if (this.run) this.valid(this.run);
	}

	cancel(reason = "cancelled") {
		const run = this.run;
		traceSubagentLaunch("cache-warming.cancel", { reason, hadRun: run !== undefined });
		this.run = undefined;
		this.inactiveReason = reason;
		run?.timer?.();
		run?.expiryTimer?.();
		run?.unsubscribe?.();
		run?.controller.abort();
	}

	private invalidReason(run: WarmRun) {
		if (this.owner.getMode() !== "streaming") return "not-streaming-mode";

		if (!this.owner.isIdle()) return "parent-active";

		if (waitedWorkCount() === 0) return "no-owned-work";

		if (this.clock.now() >= run.expiresAt) return "horizon-reached";

		return run.request.isCurrent() ? undefined : "request-changed";
	}

	private valid(run: WarmRun) {
		if (this.run !== run) return false;

		try {
			const reason = this.invalidReason(run);

			if (reason) this.cancel(reason);

			return !reason;
		} catch {
			this.cancel("extension-error");

			return false;
		}
	}

	private withinCacheLifetime(run: WarmRun) {
		if (this.clock.now() < run.cacheExpiresAt) return true;
		this.cancel("refresh-deadline-missed");

		return false;
	}

	private admitsDispatch(run: WarmRun) {
		const { spentUsd, pendingUsd } = run.wait;

		if (spentUsd + (pendingUsd ?? 0) + run.plan.warmCost > run.plan.missCost) {
			this.cancel("budget-reached");

			return false;
		}

		// WARNING: an earlier run's replay is unresolved; this run has no timer until settleReplay resumes it, so every replay outcome must settle.
		if (pendingUsd !== undefined) {
			run.refreshing = false;

			return false;
		}

		return this.withinCacheLifetime(run);
	}

	private arm(run: WarmRun) {
		run.refreshing = false;
		run.timer?.();
		run.timer = this.clock.after(Math.max(0, run.nextWarmAt - this.clock.now()), () => {
			void this.refresh(run);
		});
	}

	private schedule(run: WarmRun, cacheWrittenAt: number) {
		if (!this.valid(run)) return;
		run.nextWarmAt = cacheWrittenAt + run.plan.intervalMs;
		run.cacheExpiresAt = cacheWrittenAt + run.plan.ttlMs;

		if (run.nextWarmAt >= run.expiresAt) {
			this.cancel("horizon-reached");

			return;
		}

		if (this.admitsDispatch(run)) this.arm(run);
	}

	private async refresh(run: WarmRun) {
		run.timer = undefined;

		if (!this.valid(run) || !this.admitsDispatch(run)) return;
		run.refreshing = true;

		try {
			const decision = await run.request.decide(run.plan);

			if (!this.valid(run) || !this.withinCacheLifetime(run)) return;

			if (decision !== "warm") {
				this.cancel("provider-veto");

				return;
			}

			if (!this.admitsDispatch(run)) return;

			if (this.clock.now() < run.nextWarmAt) {
				this.arm(run);

				return;
			}

			await this.replayWarm(run);
		} catch {
			if (this.run === run) this.cancel("replay-failed");
		}
	}

	private async replayWarm(run: WarmRun) {
		const { request, plan, wait } = run;
		const attemptedAt = this.clock.now();
		wait.pendingUsd = plan.warmCost;

		let response: Awaited<ReturnType<DelegatedWarmRequest["replay"]>>;

		try {
			response = await request.replay(run.controller.signal);
		} catch (error) {
			this.settleReplay(wait, plan.warmCost);
			throw error;
		}

		const failed = response.stopReason === "error" || response.stopReason === "aborted";
		const cancelled = !this.valid(run);
		this.settleReplay(wait, replayCharge(plan, response.usage), failed ? undefined : attemptedAt);

		const warmUsage: DelegatedWarmUsage = {
			provider: response.provider,
			model: response.responseModel ?? response.model,
			usage: response.usage,
			requestStartedAt: request.startedAt,
			attemptedAt,
			cancelled,
		};

		request.recordUsage(failed ? { ...warmUsage, failed: true } : warmUsage);

		if (!this.valid(run)) return;

		if (failed) this.cancel("replay-failed");
		else this.schedule(run, attemptedAt);
	}

	private settleReplay(wait: WaitLedger, chargeUsd: number, warmedAt?: number) {
		delete wait.pendingUsd;
		wait.spentUsd += chargeUsd;

		if (warmedAt !== undefined) wait.lastWarmAttemptAt = Math.max(wait.lastWarmAttemptAt ?? warmedAt, warmedAt);
		this.resumeParked(wait);
	}

	private resumeParked(wait: WaitLedger) {
		const { run } = this;

		if (run?.wait !== wait || run.refreshing) return;
		const warmedAt = wait.lastWarmAttemptAt;

		if (warmedAt !== undefined) {
			run.nextWarmAt = Math.max(run.nextWarmAt, warmedAt + run.plan.intervalMs);
			run.cacheExpiresAt = Math.max(run.cacheExpiresAt, warmedAt + run.plan.ttlMs);
		}

		this.arm(run);
	}
}
