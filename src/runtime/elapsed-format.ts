export function formatElapsed(seconds: number) {
	const s = Math.round(seconds);
	const m = Math.floor(s / 60);

	return m > 0 ? `${m}m ${s % 60}s` : `${s}s`;
}

export function formatElapsedSince(from: number, now: number) {
	return formatElapsed(Math.max(0, now - from) / 1000);
}

// WARNING: tied to the rounding of formatElapsed: its whole seconds round, so the text changes at each half second.
export function nextElapsedChangeAt(from: number, now: number) {
	return from + (Math.round(Math.max(0, now - from) / 1000) + 0.5) * 1000;
}
