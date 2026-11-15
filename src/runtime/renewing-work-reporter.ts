import type { WorkReporter } from "./work-reporting.ts";

/** Positive work is rewritten this often, well inside each transport's expiry, so only a dead Pi's report runs out. */
const HEARTBEAT_MS = 10_000;

/**
 * Serialized outstanding-work writes over one transport. `write(count, background, jobs)` sends the counts in the
 * transport's own form, expiry included; `clear()` removes them once at stop, after queued writes drain. Writes fail
 * open: a failed write is retried only by the heartbeat, which runs while any count is positive; all zero stops
 * renewal. A publish of the counts already written is skipped; a heartbeat always writes.
 */
export function createRenewingWorkReporter(
	write: (count: number, background: number, jobs: number) => Promise<void>,
	clear: () => Promise<void>,
): WorkReporter {
	let stopped = false;
	let stopping: Promise<void> | undefined;
	let count = 0;
	let background = 0;
	let jobs = 0;
	let lastWritten: string | undefined;
	let timer: ReturnType<typeof setTimeout> | undefined;
	let pending = Promise.resolve();

	async function report(refresh: boolean): Promise<void> {
		const value = `${count}:${background}:${jobs}`;

		if (stopped || (!refresh && lastWritten === value)) return;

		try {
			await write(count, background, jobs);
			lastWritten = value;
		} catch {
			// Fail open. Only an outstanding-work heartbeat retries, at most
			// once per interval; zero stops renewal and stale metadata expires.
		}
	}

	function enqueue(refresh = false): Promise<void> {
		pending = pending.then(() => report(refresh)).catch(() => {});

		return pending;
	}

	async function clearReport(): Promise<void> {
		try {
			await clear();
		} catch {}
	}

	async function heartbeat(): Promise<void> {
		await enqueue(true);

		if (!stopped && outstanding() && !timer) renew();
	}

	function outstanding(): boolean {
		return count > 0 || jobs > 0;
	}

	function renew(): void {
		timer = setTimeout(() => {
			timer = undefined;
			void heartbeat();
		}, HEARTBEAT_MS);
		timer.unref?.();
	}

	return {
		publish(total, backgroundTotal, jobsTotal) {
			if (stopped) return pending;
			count = total;
			background = backgroundTotal;
			jobs = jobsTotal;

			if (outstanding() && !timer) renew();

			if (!outstanding() && timer) {
				clearTimeout(timer);
				timer = undefined;
			}

			return enqueue();
		},
		stop() {
			if (stopping) return stopping;
			stopped = true;

			if (timer) clearTimeout(timer);
			timer = undefined;
			stopping = pending.then(clearReport);

			return stopping;
		},
	};
}
