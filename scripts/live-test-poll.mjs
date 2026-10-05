/**
 * Resolve after `ms` milliseconds.
 *
 * @param {number} ms
 * @returns {Promise<void>}
 */
export function sleep(ms) {
	return new Promise((done) => setTimeout(done, ms));
}

/**
 * Run `step` until it returns a value other than `undefined`, then return that
 * value; return `undefined` once `timeoutMs` has elapsed. The deadline is
 * checked before each attempt (a zero timeout never runs `step`), and
 * `intervalMs` is slept after each attempt that produced no value. `step` may be
 * async; a thrown error stops polling and propagates.
 *
 * @template T
 * @param {() => T | undefined | Promise<T | undefined>} step
 * @param {{ timeoutMs: number, intervalMs: number }} options
 * @returns {Promise<T | undefined>}
 */
export async function pollUntil(step, options) {
	const deadline = Date.now() + options.timeoutMs;

	// Each attempt must finish before the next starts: the steps observe and
	// mutate live panes and sessions, so they cannot run concurrently.
	/* oxlint-disable no-await-in-loop -- intentional sequential polling */
	while (Date.now() < deadline) {
		const result = await step();

		if (result !== undefined) return result;
		await sleep(options.intervalMs);
	}
	/* oxlint-enable no-await-in-loop */

	return undefined;
}
