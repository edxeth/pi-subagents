import type { WorkReporter } from "./work-reporting.ts";

const HEARTBEAT_MS = 10_000;

export function createRenewingWorkReporter(
	write: (count: number, background: number, jobs: number) => Promise<void>,
	clear: () => Promise<void>,
) {
	let stopped = false;
	let stopping: Promise<void> | undefined;
	let count = 0;
	let background = 0;
	let jobs = 0;
	let lastWritten: string | undefined;
	let timer: ReturnType<typeof setTimeout> | undefined;
	let pending = Promise.resolve();

	async function report(refresh: boolean) {
		const value = `${count}:${background}:${jobs}`;

		if (stopped || (!refresh && lastWritten === value)) return;

		try {
			await write(count, background, jobs);
			lastWritten = value;
		} catch {}
	}

	function enqueue(refresh = false) {
		pending = pending.then(() => report(refresh)).catch(() => {});

		return pending;
	}

	async function clearReport() {
		try {
			await clear();
		} catch {}
	}

	async function heartbeat() {
		await enqueue(true);

		if (!stopped && outstanding() && !timer) renew();
	}

	function outstanding() {
		return count > 0 || jobs > 0;
	}

	function renew() {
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
	} satisfies WorkReporter;
}
