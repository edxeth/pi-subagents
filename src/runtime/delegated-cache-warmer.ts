import type { AssistantMessage, Usage } from "@earendil-works/pi-ai";
import type { CacheWarmPlan } from "./cache-warming-policy.ts";

const MAX_DELEGATED_WARMING_AGE_MS = 60 * 60_000;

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

interface WarmRun {
	source: DelegatedWarmRequest;
	request: DelegatedWarmRequest;
	plan: Extract<CacheWarmPlan, { kind: "eligible" }>;
	controller: AbortController;
	expiresAt: number;
	nextWarmAt: number;
	dispatchDeadline: number;
	timer?: () => void;
	expiryTimer?: () => void;
	unsubscribe?: () => void;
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

/** One bounded replay schedule per settled parent, independent of child count. */
export class DelegatedCacheWarmer {
	private owner: DelegatedWarmOwner;
	private clock: CacheWarmClock;
	private run?: WarmRun;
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

		if (request.plan.kind === "ineligible") {
			this.cancel(request.plan.reason);

			return;
		}

		const now = this.clock.now();

		if (!warmTimesValid(request, now)) {
			this.cancel("invalid-request-time");

			return;
		}

		const run: WarmRun = {
			source: request,
			request: { ...request },
			plan: { ...request.plan },
			controller: new AbortController(),
			expiresAt: request.startedAt + MAX_DELEGATED_WARMING_AGE_MS,
			nextWarmAt: 0,
			dispatchDeadline: 0,
		};

		this.run = run;

		if (!this.valid(run)) return;
		run.unsubscribe = this.owner.work.subscribeRunning(() => this.reconcile());
		this.schedule(run, request.cacheWrittenAt);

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

	private withinDispatchWindow(run: WarmRun): boolean {
		if (this.clock.now() <= run.dispatchDeadline) return true;
		this.cancel("refresh-deadline-missed");

		return false;
	}

	private schedule(run: WarmRun, cacheWrittenAt: number): void {
		if (!this.valid(run)) return;
		run.nextWarmAt = cacheWrittenAt + run.plan.intervalMs;
		// Keep half the pre-expiry margin for transport dispatch, as Pi does.
		run.dispatchDeadline = run.nextWarmAt + Math.floor((run.plan.ttlMs - run.plan.intervalMs) / 2);

		if (run.nextWarmAt >= run.expiresAt) {
			this.cancel("horizon-reached");

			return;
		}

		if (!this.withinDispatchWindow(run)) return;
		this.currentStatus = {
			state: "scheduled",
			nextWarmAt: run.nextWarmAt,
			expiresAt: run.expiresAt,
		};
		run.timer = this.clock.after(Math.max(0, run.nextWarmAt - this.clock.now()), () => {
			void this.refresh(run);
		});
	}

	/** Still ownable and inside the transport dispatch budget; `valid` first, as the caller ordered. */
	private settled(run: WarmRun): boolean {
		return this.valid(run) && this.withinDispatchWindow(run);
	}

	private async refresh(run: WarmRun): Promise<void> {
		run.timer = undefined;

		if (!this.settled(run)) return;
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

			await this.replayWarm(run);
		} catch {
			if (this.run === run) this.cancel("replay-failed");
		}
	}

	private async replayWarm(run: WarmRun): Promise<void> {
		const attemptedAt = this.clock.now();

		const response = await run.request.replay({
			signal: run.controller.signal,
			maxTokens: 1,
			maxRetries: 0,
		});

		this.recordWarmUsage(run, response, attemptedAt);

		if (!this.valid(run)) return;

		const failed = response.stopReason === "error" || response.stopReason === "aborted";

		if (failed) {
			this.cancel("replay-failed");

			return;
		}

		this.schedule(run, attemptedAt);
	}

	private recordWarmUsage(
		run: WarmRun,
		response: Awaited<ReturnType<DelegatedWarmRequest["replay"]>>,
		attemptedAt: number,
	): void {
		const current = this.valid(run);

		const failed = response.stopReason === "error" || response.stopReason === "aborted";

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

		run.request.recordUsage(failed ? { ...warmUsage, failed: true } : warmUsage);
	}
}
