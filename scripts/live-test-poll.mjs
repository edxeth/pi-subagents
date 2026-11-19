import timers from "node:timers/promises";

export async function pollUntil(step, options) {
	const deadline = Date.now() + options.timeoutMs;

	/* oxlint-disable no-await-in-loop -- Each attempt must finish before the next starts: the steps observe and mutate live panes and sessions, so they cannot run concurrently */
	while (Date.now() < deadline) {
		const result = await step();

		if (result !== undefined) return result;
		await timers.setTimeout(options.intervalMs);
	}
	/* oxlint-enable no-await-in-loop */

	return undefined;
}

export async function holdsFor(check, options) {
	const deadline = Date.now() + options.windowMs;

	/* oxlint-disable no-await-in-loop -- Each check reads live state after the previous one: the window proves the state held at every look */
	while (Date.now() < deadline) {
		if (!(await check())) return false;
		await timers.setTimeout(options.intervalMs);
	}
	/* oxlint-enable no-await-in-loop */

	return Boolean(await check());
}
