import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { RunError } from "./exit-signal.ts";

export const PROVIDER_ERROR_RECOVERY_DELAYS_MS = [30_000, 60_000, 90_000] as const;

export const MIN_PROVIDER_ERROR_RECOVERY_DELAY_MS = 10_000;

export const RECOVERY_NUDGE = "continue";

const IDLE_POLL_MS = 250;

const PROVIDER_ERROR_RECOVERY_DELAYS_ENV = "PI_SUBAGENT_PROVIDER_RECOVERY_DELAYS_MS";

export function resolveProviderRecoveryDelaysMs(raw = process.env[PROVIDER_ERROR_RECOVERY_DELAYS_ENV]) {
	if (!raw) return PROVIDER_ERROR_RECOVERY_DELAYS_MS;

	const parsed = raw
		.split(",")
		.map((part) => Number.parseInt(part.trim(), 10))
		.filter((ms) => Number.isFinite(ms) && ms >= 0)
		.map((ms) => Math.max(ms, MIN_PROVIDER_ERROR_RECOVERY_DELAY_MS));

	return parsed.length > 0 ? parsed : PROVIDER_ERROR_RECOVERY_DELAYS_MS;
}

type Timer = ReturnType<typeof setTimeout>;

export interface ProviderErrorRecoveryRuntime {
	sendUserMessage(message: string): void;
	fail(ctx: ExtensionContext, error: RunError): void;
	showCountdown?(ctx: ExtensionContext, message: string | undefined): void;
}

export class ProviderErrorRecoveryController {
	private consecutiveFailures = 0;
	private timer: Timer | undefined;
	private countdown: { ctx: ExtensionContext; interval: Timer } | undefined;
	private readonly runtime: ProviderErrorRecoveryRuntime;
	private readonly recoveryDelaysMs: readonly number[];

	constructor(runtime: ProviderErrorRecoveryRuntime, recoveryDelaysMs: readonly number[]) {
		this.runtime = runtime;
		this.recoveryDelaysMs = recoveryDelaysMs;

		if (this.recoveryDelaysMs.length === 0) {
			throw new Error("Provider error recovery needs at least one delay.");
		}
	}

	handleProviderError(error: RunError, ctx: ExtensionContext) {
		this.cancelPendingRecovery();
		const failureNumber = this.consecutiveFailures + 1;
		const delay = this.recoveryDelaysMs[Math.min(failureNumber, this.recoveryDelaysMs.length) - 1];
		this.startCountdown(ctx, failureNumber, delay);
		this.schedule(() => {
			this.consecutiveFailures = failureNumber;
			this.recoverWhenIdle(error, ctx, failureNumber);
		}, delay);
	}

	cancelPendingRecovery(resetFailures = false) {
		clearTimeout(this.timer);
		this.timer = undefined;
		this.stopCountdown();

		if (resetFailures) this.consecutiveFailures = 0;
	}

	private recoverWhenIdle(error: RunError, ctx: ExtensionContext, failureNumber: number) {
		let idle: boolean;

		// WARNING: a session disposed without session_shutdown leaves this timer with a stale context, which throws: nothing is left to recover.
		try {
			idle = ctx.isIdle();
		} catch {
			this.cancelPendingRecovery();

			return;
		}

		if (!idle) {
			this.schedule(() => this.recoverWhenIdle(error, ctx, failureNumber), IDLE_POLL_MS);

			return;
		}

		this.stopCountdown();

		if (this.isFinalFailure(failureNumber)) {
			this.runtime.fail(ctx, {
				errorMessage: formatRecoveryExhaustedMessage(failureNumber, error.errorMessage),
				stopReason: error.stopReason,
			});

			return;
		}

		this.runtime.sendUserMessage(RECOVERY_NUDGE);
	}

	// WARNING: the countdown of a final failure ends in the run's failure, not in another attempt.
	private isFinalFailure(failureNumber: number) {
		return failureNumber >= this.recoveryDelaysMs.length;
	}

	private schedule(callback: () => void, delayMs: number) {
		this.timer = setTimeout(callback, delayMs);
		this.timer.unref();
	}

	private startCountdown(ctx: ExtensionContext, failureNumber: number, delayMs: number) {
		if (!this.runtime.showCountdown) return;
		let remaining = Math.max(1, Math.ceil(delayMs / 1000));

		const action = this.isFinalFailure(failureNumber) ? "final recovery attempt" : "automatic retry";
		const count = `${failureNumber}/${this.recoveryDelaysMs.length}`;
		const paint = () => this.paintCountdown(ctx, `Provider error — ${action} in ${remaining}s (${count})`);

		const interval = setInterval(() => {
			remaining = Math.max(0, remaining - 1);
			paint();
		}, 1000);

		interval.unref();
		this.countdown = { ctx, interval };
		paint();
	}

	private stopCountdown() {
		if (!this.countdown) return;
		const { ctx, interval } = this.countdown;
		clearInterval(interval);
		this.countdown = undefined;
		this.paintCountdown(ctx, undefined);
	}

	private paintCountdown(ctx: ExtensionContext, message: string | undefined) {
		// WARNING: a stale context throws here too; its footer is gone with its session.
		try {
			this.runtime.showCountdown?.(ctx, message);
		} catch {}
	}
}

export function formatRecoveryExhaustedMessage(failureNumber: number, lastError: string) {
	return `Provider/agent error recovery exhausted after ${failureNumber} consecutive completed-on-error failures. Last error: ${lastError}`;
}
