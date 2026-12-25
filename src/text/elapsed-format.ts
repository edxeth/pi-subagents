export function formatElapsed(seconds: number) {
	return formatCountingElapsed(seconds).replace(/ 0s$/, "");
}

// WARNING: a time still counting keeps its seconds part (`3m 0s`): a live label must not shrink to `3m` and jump each minute.
export function formatCountingElapsed(seconds: number) {
	const s = Math.round(seconds);
	const m = Math.floor(s / 60);

	return m > 0 ? `${m}m ${s % 60}s` : `${s}s`;
}

const SECONDS_WITH_TENTHS = 60;

export function formatRan(ms: number) {
	const seconds = ms / 1000;

	return seconds < SECONDS_WITH_TENTHS ? `${seconds.toFixed(1)}s` : formatElapsed(seconds);
}

export function formatElapsedSince(from: number, now: number) {
	return formatCountingElapsed(Math.max(0, now - from) / 1000);
}

// WARNING: tied to the rounding of formatElapsedSince: its whole seconds round, so the text changes at each half second.
export function nextElapsedChangeAt(from: number, now: number) {
	return from + (Math.round(Math.max(0, now - from) / 1000) + 0.5) * 1000;
}
