import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { isMuxAvailable } from "./core.ts";
import { createHerdrCoreWorkReporter } from "./herdr-core-work.ts";
import { runningJobCount, subscribeJobs } from "../jobs/background-jobs.ts";
import { backgroundWorkCount, outstandingWork } from "../child-run/outstanding-work.ts";

export interface WorkReporter {
	publish(count: number, background: number, jobs: number): Promise<void>;
	stop(): Promise<void>;
}

export function connectWorkReporter(ctx: { mode: string }) {
	if (ctx.mode !== "tui" || !isMuxAvailable()) return Promise.resolve(undefined);

	return createHerdrCoreWorkReporter(ctx);
}

export function registerOutstandingWorkReporting(
	pi: ExtensionAPI,
	connect: (ctx: ExtensionContext) => Promise<WorkReporter | undefined> = (ctx) => connectWorkReporter(ctx),
) {
	let ready: Promise<void> = Promise.resolve();
	let reporter: WorkReporter | undefined;
	let unsubscribe: (() => void) | undefined;
	let stopped = true;
	let pending: Promise<void> = Promise.resolve();
	let retryAt = 0;
	let retryTimer: ReturnType<typeof setTimeout> | undefined;
	let startCtx: ExtensionContext | undefined;
	const retryAfterMs = 10_000;
	let connecting = false;

	async function attempt(ctx: ExtensionContext) {
		if (connecting || reporter) return;
		connecting = true;
		let failed = false;

		try {
			const connected = await connect(ctx);

			if (stopped) {
				await connected?.stop();

				return;
			}

			if (!connected) {
				startCtx = undefined;
				unsubscribe?.();

				return;
			}

			reporter = connected;
		} catch {
			retryAt = Date.now() + retryAfterMs;
			failed = true;
		} finally {
			connecting = false;

			if (failed && (outstandingWork.count > 0 || runningJobCount() > 0)) scheduleReconnect();
		}
	}

	function scheduleReconnect() {
		if (retryTimer || connecting || stopped || reporter || !startCtx) return;
		retryTimer = setTimeout(
			() => {
				retryTimer = undefined;

				if (stopped || !startCtx || reporter) return;
				void attempt(startCtx).then(() => (reporter ? publish() : undefined));
			},
			Math.max(0, retryAt - Date.now()),
		);
		retryTimer.unref?.();
	}

	function publish() {
		pending = pending
			.then(() => {
				if (!stopped && !reporter && startCtx) scheduleReconnect();

				return stopped ? undefined : reporter?.publish(outstandingWork.count, backgroundWorkCount(), runningJobCount());
			})
			.catch(() => {});

		return pending;
	}

	async function flush() {
		await ready;
		await publish();
	}

	pi.on("tool_result", async () => {
		await flush();
	});
	pi.on("agent_settled", async () => {
		await flush();
	});

	return {
		start(ctx: ExtensionContext) {
			stopped = false;
			startCtx = ctx;

			const unsubscribeWork = outstandingWork.subscribe(() => {
				void publish();
			});

			const unsubscribeJobs = subscribeJobs(() => {
				void publish();
			});

			unsubscribe = () => {
				unsubscribeWork();
				unsubscribeJobs();
			};

			ready = attempt(ctx).then(() => (reporter ? publish() : undefined));

			return ready;
		},
		async stop() {
			stopped = true;

			if (retryTimer) {
				clearTimeout(retryTimer);
				retryTimer = undefined;
			}

			unsubscribe?.();
			unsubscribe = undefined;
			startCtx = undefined;
			await ready;
			await pending;
			await reporter?.stop();
			reporter = undefined;
		},
	};
}
