import { childLaunchName, childSurface } from "../launch/child-launch-env.ts";
import { traceSubagentLaunch } from "../launch/process/trace.ts";
import { callerTerminal, isMuxAvailable } from "./core.ts";
import { labelHerdrCoreTerminalAsync } from "./herdr-core.ts";

export const HERDR_CORE_WORK_LABEL = "pi-subagents.work.v1";

export const HERDR_CORE_JOBS_LABEL = "pi-subagents.jobs.v1";

const HEARTBEAT_MS = 10_000;

// WARNING: the Herdr app drops a label past its expiry, so one lost heartbeat must not lapse it.
const TTL_MS = 3 * HEARTBEAT_MS;

export interface WorkReporter {
	publish(count: number, background: number, jobs: number): Promise<void>;
	stop(): Promise<void>;
}

type LabelCall = (terminal: string, assignments: string[]) => Promise<void>;

export function connectWorkReporter(ctx: { mode: string }) {
	return isMuxAvailable() ? createHerdrCoreWorkReporter(ctx) : undefined;
}

export function createHerdrCoreWorkReporter(
	ctx: { mode: string },
	environment: NodeJS.ProcessEnv = process.env,
	label: LabelCall = labelHerdrCoreTerminalAsync,
) {
	const terminal = callerTerminal(environment);

	if (ctx.mode !== "tui" || !terminal) return undefined;

	if (childLaunchName(environment) && childSurface(environment) !== terminal) return undefined;

	return createRenewingWorkReporter(
		(count, background, jobs) => {
			const expiresAt = Date.now() + TTL_MS;

			return label(terminal, [
				`${HERDR_CORE_WORK_LABEL}=${count > 0 ? `${count}:${background}:${expiresAt}` : ""}`,
				`${HERDR_CORE_JOBS_LABEL}=${jobs > 0 ? `${jobs}:${expiresAt}` : ""}`,
			]);
		},
		() => label(terminal, [`${HERDR_CORE_WORK_LABEL}=`, `${HERDR_CORE_JOBS_LABEL}=`]),
	);
}

async function labelled(call: () => Promise<void>) {
	try {
		await call();

		return true;
	} catch (error) {
		traceSubagentLaunch("herdr-core.work-label-failed", {
			error: error instanceof Error ? error.message : String(error),
		});

		return false;
	}
}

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

		if (await labelled(() => write(count, background, jobs))) lastWritten = value;
	}

	function enqueue(refresh = false) {
		pending = pending.then(() => report(refresh));

		return pending;
	}

	async function clearAfterPending() {
		await pending;
		await labelled(clear);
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
		timer.unref();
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
			clearTimeout(timer);
			timer = undefined;
			stopping = clearAfterPending();

			return stopping;
		},
	} satisfies WorkReporter;
}
