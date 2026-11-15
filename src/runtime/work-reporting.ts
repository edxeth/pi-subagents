import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { isMuxAvailable } from "../mux/core.ts";
import { createHerdrCoreWorkReporter } from "../mux/herdr-core-work.ts";
import { runningJobCount, subscribeJobs } from "./background-jobs.ts";
import { backgroundWorkCount, outstandingWork } from "./outstanding-work.ts";

/** Optional transport for session-scoped outstanding-work facts, never native agent status. */
export interface WorkReporter {
	/**
	 * `count`: every running owned child; `background`: those of them without a terminal of their own; `jobs`: the
	 * running `background_command` jobs of this process.
	 */
	publish(count: number, background: number, jobs: number): Promise<void>;
	stop(): Promise<void>;
}

/**
 * Report delegated work as a label on Pi's own herdr-core terminal, in TUI mode only; outside a herdr-core terminal
 * nothing reports. Deciding that starts no multiplexer CLI.
 */
export function connectWorkReporter(ctx: { mode: string }): Promise<WorkReporter | undefined> {
	if (ctx.mode !== "tui" || !isMuxAvailable()) return Promise.resolve(undefined);

	return createHerdrCoreWorkReporter(ctx);
}

/** Bind reporting to Pi lifecycle without creating resources in the extension factory. */
export function registerOutstandingWorkReporting(
	pi: ExtensionAPI,
	connect: (ctx: ExtensionContext) => Promise<WorkReporter | undefined> = (ctx) => connectWorkReporter(ctx),
) {
	let ready: Promise<void> = Promise.resolve();
	let reporter: WorkReporter | undefined;
	let unsubscribe: (() => void) | undefined;
	let stopped = true;
	let pending: Promise<void> = Promise.resolve();
	// A connect that rejected is a transient Herdr outage, not a decision about
	// this environment: retry it instead of silencing delegated-work reporting
	// for the session. Retries run on a timer, detached from the Pi event
	// handlers that motivate them, so a dead Herdr CLI can never stall a turn.
	let retryAt = 0;
	let retryTimer: ReturnType<typeof setTimeout> | undefined;
	let startCtx: ExtensionContext | undefined;
	// One retry window, paced like the reporter heartbeat: an async launch that
	// outruns a dead connect still heals within one label interval.
	const retryAfterMs = 10_000;
	// Single-flight: exactly one connect attempt may run at a time. Without
	// this, a registry event during a pending connect arms a 0ms timer whose
	// attempt wins the race and orphans the first reporter — and an orphaned
	// reporter's heartbeat keeps rewriting the terminal label forever.
	let connecting = false;

	async function attempt(ctx: ExtensionContext): Promise<void> {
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
				// Definitive: this environment never reports. No retry.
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

			// Keep retrying while work is waiting on a dead connect; an idle
			// count=0 session stops here until the next Pi event re-arms it.
			// Scheduled after the flag clears, or the guard would eat it.
			if (failed && (outstandingWork.count > 0 || runningJobCount() > 0)) scheduleReconnect();
		}
	}

	function scheduleReconnect(): void {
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

	function publish(): Promise<void> {
		// Read the current count when this serialized write runs, not when queued.
		pending = pending
			.then(() => {
				// A publish with no reporter and work to report is the wakeup that
				// arms the one-shot reconnect; the attempt itself never runs here.
				if (!stopped && !reporter && startCtx) scheduleReconnect();

				return stopped ? undefined : reporter?.publish(outstandingWork.count, backgroundWorkCount(), runningJobCount());
			})
			.catch(() => {});

		return pending;
	}

	async function flush(): Promise<void> {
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
		start(ctx: ExtensionContext): Promise<void> {
			stopped = false;
			startCtx = ctx;

			const unsubscribeWork = outstandingWork.subscribe(() => {
				void publish();
			});

			// A job's start and end change outstanding work without a Pi event of their own.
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
		async stop(): Promise<void> {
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
