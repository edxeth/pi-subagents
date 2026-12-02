export function formatElapsed(seconds: number) {
	const s = Math.round(seconds);
	const m = Math.floor(s / 60);

	return m > 0 ? `${m}m ${s % 60}s` : `${s}s`;
}

export function formatElapsedSince(from: number, now: number) {
	return formatElapsed(Math.max(0, now - from) / 1000);
}
