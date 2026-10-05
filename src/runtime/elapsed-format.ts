/** Formats a watcher elapsed duration given in seconds, e.g. `7s` or `1m 5s`. */
export function formatElapsed(seconds: number): string {
	const s = Math.round(seconds);
	const m = Math.floor(s / 60);

	return m > 0 ? `${m}m ${s % 60}s` : `${s}s`;
}
