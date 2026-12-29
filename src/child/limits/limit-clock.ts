const LONGEST_TIMER_MS = 2_147_483_647;

// WARNING: tests pass a fake LimitClock; faking setTimeout globally freezes a real Pi session.
export interface LimitClock {
	now: () => number;
	arm: (callback: () => void, ms: number) => () => void;
}

// WARNING: a longer delay than Node's timers hold fires at once, so it is cut; the pass it starts finds nothing due and arms again.
export const SYSTEM_LIMIT_CLOCK: LimitClock = {
	now: () => Date.now(),
	arm(callback, ms) {
		const timer = setTimeout(callback, Math.min(ms, LONGEST_TIMER_MS));

		timer.unref();

		return () => clearTimeout(timer);
	},
};
