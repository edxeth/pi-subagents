import { type FSWatcher, watch } from "node:fs";
import { basename, dirname } from "node:path";
import { followLauncher, type LauncherState } from "../launch/launcher-link.ts";
import { consumeSubagentExitSignal, pollForExit, type PollResult, readDoneSentinel } from "../mux/poll.ts";

export const LAUNCHER_LINK_GRACE_MS = 5000;

const FALLBACK_POLL_INTERVAL_MS = 1000;

export interface InteractiveExitWaitOptions {
	sessionFile: string;
	doneSentinelFile?: string;
	onTick?: (elapsed: number) => void;
	linkGraceMs?: number;
	pollForExit?: typeof pollForExit;
}

function launcherOutcome(state: LauncherState) {
	if (state.kind !== "gone") return undefined;

	if (state.exitCode !== undefined) return { reason: "sentinel", exitCode: state.exitCode } satisfies PollResult;

	return {
		reason: "error",
		exitCode: 1,
		errorMessage: "Interactive child process exited without a completion signal.",
	} satisfies PollResult;
}

export function waitForInteractiveExit(surface: string, signal: AbortSignal, options: InteractiveExitWaitOptions) {
	return new Promise<PollResult>((resolve, reject) => {
		const { sessionFile, doneSentinelFile } = options;
		const watchers = new Set<FSWatcher>();
		let sentinelWatcher: FSWatcher | undefined;
		let graceTimer: ReturnType<typeof setTimeout> | undefined;
		let fallback: AbortController | undefined;
		let fallbackStays = false;
		let settled = false;
		let launcher: ReturnType<typeof followLauncher>;

		const closeWatcher = (watcher: FSWatcher | undefined) => {
			if (!watcher) return;
			watcher.close();
			watchers.delete(watcher);
		};

		const stopFallback = () => {
			if (fallbackStays) return;
			fallback?.abort();
			fallback = undefined;
		};

		const stopPreLinkWatch = () => {
			clearTimeout(graceTimer);
			graceTimer = undefined;
			closeWatcher(sentinelWatcher);
			sentinelWatcher = undefined;
			stopFallback();
		};

		const onAbort = () => fail(new Error("Aborted while waiting for subagent to finish"));

		const settle = (finish: () => void) => {
			if (settled) return;
			settled = true;
			stopPreLinkWatch();
			fallback?.abort();

			for (const watcher of watchers) watcher.close();
			watchers.clear();
			launcher?.stop();
			signal.removeEventListener("abort", onAbort);
			finish();
		};

		const succeed = (result: PollResult) => settle(() => resolve(result));

		function fail(error: Error) {
			settle(() => reject(error));
		}

		const check = () => {
			if (settled) return;

			try {
				const outcome =
					consumeSubagentExitSignal(sessionFile) ??
					(doneSentinelFile ? readDoneSentinel(doneSentinelFile) : null) ??
					(launcher ? launcherOutcome(launcher.state()) : undefined);

				if (outcome) succeed(outcome);
			} catch (error) {
				fail(error instanceof Error ? error : new Error(String(error)));
			}
		};

		const startFallback = (stays: boolean) => {
			fallbackStays ||= stays;

			if (settled || fallback) return;
			const controller = new AbortController();
			fallback = controller;

			(options.pollForExit ?? pollForExit)(surface, controller.signal, {
				interval: FALLBACK_POLL_INTERVAL_MS,
				sessionFile,
				doneSentinelFile,
				onTick: options.onTick,
			}).then(succeed, (error) => {
				if (!controller.signal.aborted) fail(error instanceof Error ? error : new Error(String(error)));
			});
		};

		const watchFolderFor = (file: string) => {
			const name = basename(file);

			const watcher = watch(dirname(file), (_event, changed) => {
				if (changed === null || changed === name) check();
			});

			watcher.on("error", () => {
				closeWatcher(watcher);
				startFallback(true);
			});
			watchers.add(watcher);

			return watcher;
		};

		launcher = doneSentinelFile
			? followLauncher(doneSentinelFile, (state) => {
					if (state.kind !== "waiting") stopPreLinkWatch();
					check();
				})
			: undefined;

		if (signal.aborted) return onAbort();
		signal.addEventListener("abort", onAbort, { once: true });

		try {
			watchFolderFor(`${sessionFile}.exit`);

			if (doneSentinelFile && launcher?.state().kind === "waiting") {
				sentinelWatcher = watchFolderFor(doneSentinelFile);
			}
		} catch {
			startFallback(true);
		}

		if (!launcher) startFallback(true);
		else if (launcher.state().kind === "waiting") {
			graceTimer = setTimeout(() => startFallback(false), options.linkGraceMs ?? LAUNCHER_LINK_GRACE_MS);
			graceTimer.unref();
		}

		check();
	});
}
