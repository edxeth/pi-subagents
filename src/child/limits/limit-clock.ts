// WARNING: tests pass a fake LimitClock; faking setTimeout globally freezes a real Pi session.
export interface LimitClock {
	now: () => number;
	arm: (callback: () => void, ms: number) => () => void;
}

export const SYSTEM_LIMIT_CLOCK: LimitClock = {
	now: () => Date.now(),
	arm(callback, ms) {
		const timer = setTimeout(callback, ms);

		timer.unref();

		return () => clearTimeout(timer);
	},
};
