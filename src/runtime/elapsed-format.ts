export function formatElapsed(seconds: number) {
	const s = Math.round(seconds);
	const m = Math.floor(s / 60);

	return m > 0 ? `${m}m ${s % 60}s` : `${s}s`;
}
