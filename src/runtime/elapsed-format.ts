export function formatElapsed(seconds: number) {
	const s = Math.round(seconds);
	const m = Math.floor(s / 60);

	if (m === 0) return `${s}s`;

	return s % 60 === 0 ? `${m}m` : `${m}m ${s % 60}s`;
}

// WARNING: a time still counting keeps its seconds part (`3m 0s`): a live label must not shrink to `3m` and jump each minute.
export function formatCountingElapsed(seconds: number) {
	const s = Math.round(seconds);
	const m = Math.floor(s / 60);

	return m > 0 ? `${m}m ${s % 60}s` : `${s}s`;
}

export function formatElapsedSince(from: number, now: number) {
	return formatCountingElapsed(Math.max(0, now - from) / 1000);
}

// WARNING: tied to the rounding of formatElapsedSince: its whole seconds round, so the text changes at each half second.
export function nextElapsedChangeAt(from: number, now: number) {
	return from + (Math.round(Math.max(0, now - from) / 1000) + 0.5) * 1000;
}
