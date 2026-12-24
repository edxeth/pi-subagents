import type { AssistantMessage, Usage } from "@earendil-works/pi-ai";
import { traceSubagentLaunch } from "../launch/process/trace.ts";
import type { CacheWarmPlan } from "./cache-warming-policy.ts";

const MAX_DELEGATED_WARMING_AGE_MS = 60 * 60_000;

const UNRESOLVED_RETRY_MS = 1_000;

export interface DelegatedWarmUsage {
	readonly provider: string;
	readonly model: string;
	readonly usage: Usage;
	readonly requestStartedAt: number;
	readonly attemptedAt: number;
	readonly cancelled: boolean;
	readonly failed?: true;
}

export interface DelegatedWarmRequest {
	readonly captureId: symbol;
	readonly startedAt: number;
	readonly cacheWrittenAt: number;
	readonly plan: CacheWarmPlan;
	isCurrent(): boolean;
	decide(signal: AbortSignal): Promise<"warm" | "stop">;
	replay(options: {
		signal: AbortSignal;
		maxTokens: 1;
		maxRetries: 0;
	}): Promise<Pick<AssistantMessage, "provider" | "model" | "responseModel" | "usage" | "stopReason">>;
	recordUsage(entry: DelegatedWarmUsage): void;
}

export interface DelegatedWarmOwner {
	getMode(): "off" | "streaming" | "idle";
	isIdle(): boolean;
	readonly work: {
		readonly delegatedRunningCount: number;
		subscribeRunning(listener: () => void): () => void;
	};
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

type AdmittedWarmRequest = DelegatedWarmRequest & { plan: WarmRun["plan"] };

interface WarmRun {
	source: DelegatedWarmRequest;
	request: DelegatedWarmRequest;
	plan: Extract<CacheWarmPlan, { kind: "eligible" }>;
	controller: AbortController;
	expiresAt: number;
	nextWarmAt: number;
	cacheExpiresAt: number;
	timer?: () => void;
	expiryTimer?: () => void;
	unsubscribe?: () => void;
}

interface WaitLedger {
	spentUsd: number;
	pendingUsd?: number;
	lastWarmAttemptAt?: number;
}

function warmTimesValid(request: DelegatedWarmRequest, now: number) {
	return (
		Number.isFinite(request.startedAt) &&
		Number.isFinite(request.cacheWrittenAt) &&
		request.startedAt <= request.cacheWrittenAt &&
		request.cacheWrittenAt <= now
	);
}

function usageIsReported(usage: Usage) {
	return [usage.input, usage.output, usage.cacheRead, usage.cacheWrite, usage.reasoning ?? 0, usage.totalTokens].some(
		(tokens) => Number.isFinite(tokens) && tokens > 0,
	);
}

function replayCharge(plan: { warmCost: number }, usage: Usage) {
	const total = usage.cost?.total;

	return usageIsReported(usage) && Number.isFinite(total) ? total : plan.warmCost;
}

export class DelegatedCacheWarmer {
	private owner: DelegatedWarmOwner;
	private clock: CacheWarmClock;
	private run?: WarmRun;
	private waits = new Map<symbol, WaitLedger>();
	private currentStatus: DelegatedWarmStatus = {
		state: "inactive",
		reason: "no-request",
	};

	constructor(owner: DelegatedWarmOwner, clock: CacheWarmClock = systemClock) {
		this.owner = owner;
		this.clock = clock;
	}

	get status() {
		return this.currentStatus;
	}

	start(request: DelegatedWarmRequest) {
		if (this.run?.source === request) {
			this.reconcile();

			return;
		}

		this.cancel("replaced");

		const now = this.clock.now();

		if (!this.admit(request, now)) return;

		const ledger = this.ledgerFor(request.captureId);

		const run: WarmRun = {
			source: request,
			request: { ...request },
			plan: { ...request.plan },
			controller: new AbortController(),
			expiresAt: request.startedAt + MAX_DELEGATED_WARMING_AGE_MS,
			nextWarmAt: 0,
			cacheExpiresAt: 0,
		};

		this.run = run;

		if (!this.valid(run)) return;
		run.unsubscribe = this.owner.work.subscribeRunning(() => this.reconcile());

		this.schedule(run, Math.max(request.cacheWrittenAt, ledger.lastWarmAttemptAt ?? request.cacheWrittenAt));
		this.armHorizon(run, now);
	}

	private admit(request: DelegatedWarmRequest, now: number): request is AdmittedWarmRequest {
		if (request.plan.kind === "ineligible") {
			this.cancel(request.plan.reason);

			return false;
		}

		if (!warmTimesValid(request, now)) {
			this.cancel("invalid-request-time");

			return false;
		}

		return true;
	}

	private ledgerFor(captureId: symbol) {
		const existing = this.waits.get(captureId);

		if (existing) return existing;

		this.waits.clear();
		const ledger: WaitLedger = { spentUsd: 0 };
		this.waits.set(captureId, ledger);

		return ledger;
	}

	private armHorizon(run: WarmRun, now: number) {
		if (this.run === run) {
			run.expiryTimer = this.clock.after(run.expiresAt - now, () => {
				if (this.run === run) this.cancel("horizon-reached");
			});
		}
	}

	reconcile() {
		if (this.run) this.valid(this.run);
	}

	cancel(reason = "cancelled") {
		const run = this.run;
		traceSubagentLaunch("cache-warming.cancel", { reason, hadRun: run !== undefined });
		this.run = undefined;
		this.currentStatus = { state: "inactive", reason };
		run?.timer?.();
		run?.expiryTimer?.();
		run?.unsubscribe?.();
		run?.controller.abort();
	}

	private invalidReason(run: WarmRun) {
		return this.owner.getMode() !== "streaming"
			? "not-streaming-mode"
			: !this.owner.isIdle()
				? "parent-active"
				: this.owner.work.delegatedRunningCount === 0
					? "no-owned-work"
					: this.clock.now() >= run.expiresAt
						? "horizon-reached"
						: !run.request.isCurrent()
							? "request-changed"
							: undefined;
	}

	private valid(run: WarmRun) {
		if (this.run !== run) return false;

		try {
			const reason = this.invalidReason(run);

			if (reason) {
				this.cancel(reason);

				return false;
			}

			return true;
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

	private schedule(run: WarmRun, cacheWrittenAt: number) {
		if (!this.valid(run)) return;
		run.nextWarmAt = cacheWrittenAt + run.plan.intervalMs;
		run.cacheExpiresAt = cacheWrittenAt + run.plan.ttlMs;

		if (run.nextWarmAt >= run.expiresAt) {
			this.cancel("horizon-reached");

			return;
		}

		if (this.budgetExceeded(run)) {
			this.cancel("budget-reached");

			return;
		}

		if (this.hasUnresolvedReplay(run)) {
			this.deferDispatch(run);

			return;
		}

		if (!this.withinCacheLifetime(run)) return;
		this.currentStatus = {
			state: "scheduled",
			nextWarmAt: run.nextWarmAt,
			expiresAt: run.expiresAt,
		};
		run.timer = this.clock.after(Math.max(0, run.nextWarmAt - this.clock.now()), () => {
			void this.refresh(run);
		});
	}

	private settled(run: WarmRun) {
		return this.valid(run) && this.withinCacheLifetime(run);
	}

	private budgetExceeded(run: WarmRun) {
		const wait = this.waits.get(run.source.captureId);

		return !!wait && wait.spentUsd + (wait.pendingUsd ?? 0) + run.plan.warmCost > run.plan.missCost;
	}

	private hasUnresolvedReplay(run: WarmRun) {
		return this.waits.get(run.source.captureId)?.pendingUsd !== undefined;
	}

	private deferDispatch(run: WarmRun) {
		const retryAt = this.hasUnresolvedReplay(run)
			? Math.max(run.nextWarmAt, this.clock.now() + UNRESOLVED_RETRY_MS)
			: run.nextWarmAt;

		this.currentStatus = {
			state: "scheduled",
			nextWarmAt: run.nextWarmAt,
			expiresAt: run.expiresAt,
		};
		run.timer?.();
		run.timer = this.clock.after(Math.max(0, retryAt - this.clock.now()), () => {
			void this.refresh(run);
		});
	}

	private async refresh(run: WarmRun) {
		run.timer = undefined;

		if (!this.valid(run)) return;

		if (this.budgetExceeded(run)) {
			this.cancel("budget-reached");

			return;
		}

		if (this.hasUnresolvedReplay(run)) {
			this.deferDispatch(run);

			return;
		}

		if (!this.withinCacheLifetime(run)) return;

		this.currentStatus = {
			state: "refreshing",
			nextWarmAt: run.nextWarmAt,
			expiresAt: run.expiresAt,
		};

		try {
			const decision = await run.request.decide(run.controller.signal);

			if (!this.settled(run)) return;

			if (decision !== "warm") {
				this.cancel("provider-veto");

				return;
			}

			if (this.budgetExceeded(run)) {
				this.cancel("budget-reached");

				return;
			}

			if (this.hasUnresolvedReplay(run) || this.clock.now() < run.nextWarmAt) {
				this.deferDispatch(run);

				return;
			}

			await this.replayWarm(run);
		} catch {
			if (this.run === run) this.cancel("replay-failed");
		}
	}

	private async replayWarm(run: WarmRun) {
		const attemptedAt = this.clock.now();

		const wait = this.waits.get(run.source.captureId);

		if (wait) wait.pendingUsd = run.plan.warmCost;

		let response: Awaited<ReturnType<DelegatedWarmRequest["replay"]>>;

		try {
			response = await run.request.replay({
				signal: run.controller.signal,
				maxTokens: 1,
				maxRetries: 0,
			});
		} catch (error) {
			this.settlePending(run, run.plan.warmCost);
			throw error;
		}

		const failed = response.stopReason === "error" || response.stopReason === "aborted";

		this.settleReplay(run, response, attemptedAt, failed);

		if (!this.valid(run)) {
			if (!failed) this.reconcileLateFreshness(run, attemptedAt);

			return;
		}

		if (failed) {
			this.cancel("replay-failed");

			return;
		}

		this.schedule(run, attemptedAt);
	}

	private settleReplay(
		run: WarmRun,
		response: Awaited<ReturnType<DelegatedWarmRequest["replay"]>>,
		attemptedAt: number,
		failed: boolean,
	) {
		const current = this.valid(run);

		const warmUsage = {
			provider: response.provider,
			model: response.responseModel ?? response.model,
			usage: response.usage,
			requestStartedAt: run.request.startedAt,
			attemptedAt,
			cancelled: !current || run.controller.signal.aborted,
		};

		this.settlePending(run, replayCharge(run.plan, response.usage));

		const wait = this.waits.get(run.source.captureId);

		if (wait && !failed) wait.lastWarmAttemptAt = Math.max(wait.lastWarmAttemptAt ?? attemptedAt, attemptedAt);

		run.request.recordUsage(failed ? { ...warmUsage, failed: true } : warmUsage);

		if (!current && !failed && this.run && this.run.source.captureId === run.source.captureId) {
			this.reconcileFreshness(this.run, attemptedAt);
		}
	}

	private settlePending(run: WarmRun, costUsd: number) {
		const wait = this.waits.get(run.source.captureId);

		if (!wait) return;
		delete wait.pendingUsd;
		wait.spentUsd += costUsd;
	}

	private reconcileFreshness(current: WarmRun, attemptedAt: number) {
		if (this.run !== current) return;
		current.nextWarmAt = Math.max(current.nextWarmAt, attemptedAt + current.plan.intervalMs);
		current.cacheExpiresAt = Math.max(current.cacheExpiresAt, attemptedAt + current.plan.ttlMs);

		if (!current.timer) return;
		current.timer();
		this.currentStatus = {
			state: "scheduled",
			nextWarmAt: current.nextWarmAt,
			expiresAt: current.expiresAt,
		};
		current.timer = this.clock.after(Math.max(0, current.nextWarmAt - this.clock.now()), () => {
			void this.refresh(current);
		});
	}

	private reconcileLateFreshness(run: WarmRun, attemptedAt: number) {
		if (this.run && this.run !== run && this.run.source.captureId === run.source.captureId) {
			this.reconcileFreshness(this.run, attemptedAt);
		}
	}
}
