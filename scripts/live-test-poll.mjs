export function sleep(ms) {
	return new Promise((done) => setTimeout(done, ms));
}

export async function pollUntil(step, options) {
	const deadline = Date.now() + options.timeoutMs;

	/* oxlint-disable no-await-in-loop -- Each attempt must finish before the next starts: the steps observe and mutate live panes and sessions, so they cannot run concurrently */
	while (Date.now() < deadline) {
		const result = await step();

		if (result !== undefined) return result;
		await sleep(options.intervalMs);
	}
	/* oxlint-enable no-await-in-loop */

	return undefined;
}
