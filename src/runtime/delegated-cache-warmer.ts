import type { AssistantMessage, Usage } from "@earendil-works/pi-ai";
import { traceSubagentLaunch } from "../launch/trace.ts";
import type { CacheWarmPlan } from "./cache-warming-policy.ts";

const MAX_DELEGATED_WARMING_AGE_MS = 60 * 60_000;

/** Floor between dispatch retries while an earlier replay of the same wait is still unresolved. */
const UNRESOLVED_RETRY_MS = 1_000;

/** Supplemental usage stays separate from Pi's native cache-warming totals. */
export interface DelegatedWarmUsage {
	readonly provider: string;
	readonly model: string;
	readonly usage: Usage;
	readonly requestStartedAt: number;
	readonly attemptedAt: number;
	readonly cancelled: boolean;
	/** Retain failed-response accounting without showing a successful warm notice. */
	readonly failed?: true;
}

/** Provider boundary required before a real captured request can be scheduled. */
export interface DelegatedWarmRequest {
	/**
	 * Stable identity of one captured real parent request, minted by the
	 * producer and carried through republish and re-arm. Timestamps describe
	 * age; they never identify the wait.
	 */
	readonly captureId: symbol;
	/** Time of the real parent request; neither children nor refreshes may renew it. */
	readonly startedAt: number;
	/** Last confirmed cache write/refresh, including native active-run warming. */
	readonly cacheWrittenAt: number;
	readonly plan: CacheWarmPlan;
	/** Checks the selected model, semantic context prefix and provider registration. */
	isCurrent(): boolean;
	/** Must apply provider/extension vetoes; throwing stops rather than permits replay. */
	decide(signal: AbortSignal): Promise<"warm" | "stop">;
	/** Owns fresh auth and request hooks. Only response metadata is consumed, never tools. */
	replay(options: {
		signal: AbortSignal;
		maxTokens: 1;
		maxRetries: 0;
	}): Promise<Pick<AssistantMessage, "provider" | "model" | "responseModel" | "usage" | "stopReason">>;
	/** Must persist and visibly report usage for this request's session, even after cancellation. */
	recordUsage(entry: DelegatedWarmUsage): void;
}

/** Current parent state, independent of pending-report bookkeeping. */
export interface DelegatedWarmOwner {
	getMode(): "off" | "streaming" | "idle";
	isIdle(): boolean;
	readonly work: {
		readonly delegatedRunningCount: number;
		subscribeRunning(listener: () => void): () => void;
	};
}

/** Time and cancellable timers, injected so long waits need no wall-clock test time. */
export interface CacheWarmClock {
	now(): number;
	after(delayMs: number, callback: () => void): () => void;
}

/** Observable scheduler state; adapters can render it without exposing request contents. */
export type DelegatedWarmStatus =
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

/** A captured request whose admission checks passed; the eligible plan replaces the union. */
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

/**
 * Stop-at-missCost ledger for one delegated wait, keyed by the captured real
 * parent request's stable `captureId`. A warm is dispatched only while
 * recorded spend plus reserved exposure plus the next warm's estimate stays
 * within one `missCost` — the recovery cost the wait is trying to avoid.
 * Dispatch reserves the estimate until the replay settles, so a cancelled but
 * unresolved replay still counts against the budget and at most one replay
 * per wait is unresolved; admission then waits instead of overlapping. Actual
 * charges are recorded, so an unexpectedly expensive warm can overshoot the
 * bound once; the next admission then stops. A response without reported
 * token usage is the absence of usage, not a free warm: the estimate is kept
 * as spend while the persisted receipt stays exactly as returned. The ledger
 * survives cancellation and re-arm of the same wait and resets when a new
 * real parent request is captured or the extension reloads. This bounds
 * wasted warm spend; it cannot make a warm free when upstream delays or
 * evicts the cache anyway.
 */
interface WaitLedger {
	spentUsd: number;
	/** Present while a replay is unresolved, including a zero-priced replay. */
	pendingUsd?: number;
	/** Clock time of the last replay that completed without error or abort. */
	lastWarmAttemptAt?: number;
}

/** Settlement history must be ordered and bounded by the scheduling moment. */
function warmTimesValid(request: DelegatedWarmRequest, now: number): boolean {
	return (
		Number.isFinite(request.startedAt) &&
		Number.isFinite(request.cacheWrittenAt) &&
		request.startedAt <= request.cacheWrittenAt &&
		request.cacheWrittenAt <= now
	);
}

/** Reported token counters are the evidence that a cost total describes real usage. */
function usageIsReported(usage: Usage): boolean {
	// Same evidence rule as the usage renderer: all-zero counters mean the
	// provider reported nothing, and an unknown charge is not a free one.
	return [usage.input, usage.output, usage.cacheRead, usage.cacheWrite, usage.reasoning ?? 0, usage.totalTokens].some(
		(tokens) => Number.isFinite(tokens) && tokens > 0,
	);
}

/** Actual charge when usage was reported; the warm estimate when it was not. */
function replayCharge(plan: { warmCost: number }, usage: Usage): number {
	const total = usage.cost?.total;

	return usageIsReported(usage) && Number.isFinite(total) ? total : plan.warmCost;
}

/** One bounded replay schedule per settled parent, independent of child count. */
export class DelegatedCacheWarmer {
	private owner: DelegatedWarmOwner;
	private clock: CacheWarmClock;
	private run?: WarmRun;
	private waits = new Map<symbol, WaitLedger>();
	private currentStatus: DelegatedWarmStatus = {
		state: "inactive",
		reason: "no-request",
	};

	/** Construct an inert warmer. Capturing requests and Pi lifecycle wiring belong to the adapter. */
	constructor(owner: DelegatedWarmOwner, clock: CacheWarmClock = systemClock) {
		this.owner = owner;
		this.clock = clock;
	}

	/** Read the current schedule without issuing a request or changing parent lifecycle. */
	get status(): DelegatedWarmStatus {
		return this.currentStatus;
	}

	/** Start only after settlement. Repeated settlement for the same request cannot duplicate a refresh. */
	start(request: DelegatedWarmRequest): void {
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

		// The provider excludes this warmer's own replays from observation, so the
		// ledger is the only record that they refreshed the cache. Re-arming from
		// the captured write time alone would reschedule a stale, already-extended
		// cycle; resuming from the last successful attempt keeps the wait fresh.
		this.schedule(run, Math.max(request.cacheWrittenAt, ledger.lastWarmAttemptAt ?? request.cacheWrittenAt));
		this.armHorizon(run, now);
	}

	/**
	 * Admit this capture to a wait, or cancel with the reason, in fail-fast
	 * evaluation order. The predicate carries the eligible plan through to run
	 * creation, replacing the in-body narrowing the admission checks used to
	 * provide inline.
	 */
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

	/**
	 * The producer-minted capture identity keys the wait: a new capture resets
	 * history with a fresh spend bound, the same capture re-arms this one.
	 */
	private ledgerFor(captureId: symbol): WaitLedger {
		const existing = this.waits.get(captureId);

		if (existing) return existing;

		this.waits.clear();
		const ledger: WaitLedger = { spentUsd: 0 };
		this.waits.set(captureId, ledger);

		return ledger;
	}

	/** Bound the wait at the horizon once it owns the schedule; cancel tears the timer down. */
	private armHorizon(run: WarmRun, now: number): void {
		if (this.run === run) {
			run.expiryTimer = this.clock.after(run.expiresAt - now, () => {
				if (this.run === run) this.cancel("horizon-reached");
			});
		}
	}

	/** Recheck changed owner/model/config state without moving the refresh or age deadlines. */
	reconcile(): void {
		if (this.run) this.valid(this.run);
	}

	/** Cancel on input, a new run, context/model changes, reload, shutdown or operator interruption. */
	cancel(reason = "cancelled"): void {
		const run = this.run;
		// Admission failures cancel before any run exists, so trace every cancel, not only live runs.
		traceSubagentLaunch("cache-warming.cancel", { reason, hadRun: run !== undefined });
		this.run = undefined;
		this.currentStatus = { state: "inactive", reason };
		run?.timer?.();
		run?.expiryTimer?.();
		run?.unsubscribe?.();
		run?.controller.abort();
	}

	/** Why this run may no longer dispatch, in fail-fast evaluation order. */
	private invalidReason(run: WarmRun): string | undefined {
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

	private valid(run: WarmRun): boolean {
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

	private withinCacheLifetime(run: WarmRun): boolean {
		if (this.clock.now() < run.cacheExpiresAt) return true;
		this.cancel("refresh-deadline-missed");

		return false;
	}

	private schedule(run: WarmRun, cacheWrittenAt: number): void {
		if (!this.valid(run)) return;
		run.nextWarmAt = cacheWrittenAt + run.plan.intervalMs;
		run.cacheExpiresAt = cacheWrittenAt + run.plan.ttlMs;

		if (run.nextWarmAt >= run.expiresAt) {
			this.cancel("horizon-reached");

			return;
		}

		// One wait may never spend more warming than one full-price miss,
		// including an unresolved replay's reserved estimate.
		if (this.budgetExceeded(run)) {
			this.cancel("budget-reached");

			return;
		}

		// An admitted replay may already have refreshed the cache. Wait for its
		// outcome rather than expiring the replacement against the old write.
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
		// A nextWarmAt already in the past fires immediately: a re-armed or
		// otherwise delayed run catches up while the cache is still inside its
		// declared lifetime. Dispatch never happens at or after that expiry, but
		// a request dispatched near it may still miss through upstream delay.
		run.timer = this.clock.after(Math.max(0, run.nextWarmAt - this.clock.now()), () => {
			void this.refresh(run);
		});
	}

	/** Still ownable and inside the cache's declared lifetime; `valid` first, as the caller ordered. */
	private settled(run: WarmRun): boolean {
		return this.valid(run) && this.withinCacheLifetime(run);
	}

	/** Forecast stop: recorded spend plus reserved exposure plus this warm's estimate. */
	private budgetExceeded(run: WarmRun): boolean {
		const wait = this.waits.get(run.source.captureId);

		return !!wait && wait.spentUsd + (wait.pendingUsd ?? 0) + run.plan.warmCost > run.plan.missCost;
	}

	/** True while an earlier replay of this wait has not settled yet. */
	private hasUnresolvedReplay(run: WarmRun): boolean {
		return this.waits.get(run.source.captureId)?.pendingUsd !== undefined;
	}

	/**
	 * Stay scheduled instead of dispatching a second attempt: either the
	 * reconciled schedule is not due yet, or an earlier replay is unresolved.
	 * Reconciliation re-arms the timer when the replay settles.
	 */
	private deferDispatch(run: WarmRun): void {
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

	private async refresh(run: WarmRun): Promise<void> {
		run.timer = undefined;

		if (!this.valid(run)) return;

		// Refuse before the decision event when the forecast already fails.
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

			// Fresh admission: the ledger and schedule may have been reconciled
			// while the decision was pending. This check and the reserve below
			// run in one synchronous turn, so admission cannot race a settle.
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

	private async replayWarm(run: WarmRun): Promise<void> {
		const attemptedAt = this.clock.now();

		// Reserve synchronously after admission so no other dispatch of this
		// wait can slip in while the replay is unresolved.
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
			// A rejected replay's charge is unknowable: keep the reserved
			// estimate as spend rather than silently freeing the exposure.
			this.settlePending(run, run.plan.warmCost);
			throw error;
		}

		const failed = response.stopReason === "error" || response.stopReason === "aborted";

		this.settleReplay(run, response, attemptedAt, failed);

		if (!this.valid(run)) {
			// A completed response still wrote the upstream cache even though the
			// run was cancelled meanwhile; a current same-capture run re-arms from it.
			if (!failed) this.reconcileLateFreshness(run, attemptedAt);

			return;
		}

		if (failed) {
			this.cancel("replay-failed");

			return;
		}

		// Anchor the next cycle to the actual attempt: the cache now lives from
		// here, not from the original parent request.
		this.schedule(run, attemptedAt);
	}

	/**
	 * Convert the reserved exposure into the settled charge before persisting
	 * the receipt: a recording failure must not lose spend the next admission
	 * still has to count. The receipt keeps the usage exactly as returned.
	 */
	private settleReplay(
		run: WarmRun,
		response: Awaited<ReturnType<DelegatedWarmRequest["replay"]>>,
		attemptedAt: number,
		failed: boolean,
	): void {
		const current = this.valid(run);

		// Aborting a dispatched request does not refund it. Account even a late
		// response through the captured session's sink, without reviving its timer.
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

		// A successful response refreshed the cache even though this run was
		// replaced meanwhile; a current same-capture run inherits the freshness.
		if (!current && !failed && this.run && this.run.source.captureId === run.source.captureId) {
			this.reconcileFreshness(this.run, attemptedAt);
		}
	}

	/** Release one reserve and add its charge; a replaced wait cannot contaminate the new one. */
	private settlePending(run: WarmRun, costUsd: number): void {
		const wait = this.waits.get(run.source.captureId);

		if (!wait) return;
		delete wait.pendingUsd;
		wait.spentUsd += costUsd;
	}

	/** Pull a late same-capture success into the current run without moving its original horizon. */
	private reconcileFreshness(current: WarmRun, attemptedAt: number): void {
		if (this.run !== current) return;
		current.nextWarmAt = Math.max(current.nextWarmAt, attemptedAt + current.plan.intervalMs);
		current.cacheExpiresAt = Math.max(current.cacheExpiresAt, attemptedAt + current.plan.ttlMs);

		// A run parked behind the settled replay or waiting on its timer re-arms
		// now; a run inside decide() re-checks the reconciled fields after it.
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

	private reconcileLateFreshness(run: WarmRun, attemptedAt: number): void {
		if (this.run && this.run !== run && this.run.source.captureId === run.source.captureId) {
			this.reconcileFreshness(this.run, attemptedAt);
		}
	}
}
