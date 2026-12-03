import { type FSWatcher, statSync, watch } from "node:fs";
import { basename, dirname } from "node:path";
import { followLauncher, type LauncherState } from "../launch/launcher-link.ts";
import { pollForExit, type PollResult, readDoneSentinel, readSubagentExitSignal } from "../mux/poll.ts";
import { clearSubagentExitSidecar } from "../session/exit-sidecar.ts";

export const LAUNCHER_LINK_GRACE_MS = 5000;

const FALLBACK_POLL_INTERVAL_MS = 1000;

export interface InteractiveExitWaitOptions {
	sessionFile: string;
	doneSentinelFile?: string;
	onTick?: (elapsed: number) => void;
	linkGraceMs?: number;
	pollForExit?: typeof pollForExit;
	detach?: AbortSignal;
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
		const watchers = new Set<{ close: () => void }>();
		let sentinelWatcher: { close: () => void } | undefined;
		let graceTimer: ReturnType<typeof setTimeout> | undefined;
		let fallback: AbortController | undefined;
		let fallbackStays = false;
		let settled = false;
		let launcher: ReturnType<typeof followLauncher>;

		const stopFallback = () => {
			if (fallbackStays) return;
			fallback?.abort();
			fallback = undefined;
		};

		const stopPreLinkWatch = () => {
			clearTimeout(graceTimer);
			graceTimer = undefined;
			sentinelWatcher?.close();
			sentinelWatcher = undefined;
			stopFallback();
		};

		const onAbort = () => fail(new Error("Aborted while waiting for subagent to finish"));

		const settle = (finish: () => void) => {
			if (settled) return;
			settled = true;
			stopPreLinkWatch();
			fallback?.abort();

			for (const watcher of Array.from(watchers)) watcher.close();
			watchers.clear();
			launcher?.stop();
			signal.removeEventListener("abort", onAbort);
			options.detach?.removeEventListener("abort", onDetach);
			finish();
		};

		// WARNING: a detached wait never settles: a child that outlives its parent must get neither a cancellation result nor a closed pane.
		function onDetach() {
			settle(() => {});
		}

		const succeed = (result: PollResult) => settle(() => resolve(result));

		function fail(error: Error) {
			settle(() => reject(error));
		}

		const readRecordedOutcome = () => {
			const exitRecord = readSubagentExitSignal(sessionFile);

			if (exitRecord) return { result: exitRecord, fromExitRecord: true };

			// WARNING: while the launcher is linked its child still runs: a closed pane's shell writes its done marker before the child has written its exit record.
			if (launcher?.state().kind === "linked") return undefined;

			const other =
				(doneSentinelFile ? readDoneSentinel(doneSentinelFile) : null) ??
				(launcher ? launcherOutcome(launcher.state()) : undefined);

			return other ? { result: other, fromExitRecord: false } : undefined;
		};

		// WARNING: settle only here, and never consume a record before settling on it: a second destructive reader turned a child's error into success.
		const decide = (observed?: PollResult) => {
			if (settled) return;

			try {
				const recorded = readRecordedOutcome();

				if (recorded?.fromExitRecord) clearSubagentExitSidecar(sessionFile);
				const outcome = recorded?.result ?? observed;

				if (outcome) succeed(outcome);
			} catch (error) {
				fail(error instanceof Error ? error : new Error(String(error)));
			}
		};

		const check = () => decide();

		const startFallback = (stays: boolean) => {
			fallbackStays ||= stays;

			if (settled || fallback) return;
			const controller = new AbortController();
			fallback = controller;
			const current = () => !settled && !controller.signal.aborted;

			(options.pollForExit ?? pollForExit)(surface, controller.signal, {
				interval: FALLBACK_POLL_INTERVAL_MS,
				doneSentinelFile,
				readOutcome: () => readRecordedOutcome()?.result ?? null,
				onTick: (elapsed) => {
					if (current()) options.onTick?.(elapsed);
				},
			}).then(
				(result) => (current() ? decide(result) : undefined),
				(error) => {
					if (!current()) return;
					decide();
					fail(error instanceof Error ? error : new Error(String(error)));
				},
			);
		};

		const watchFolderFor = (file: string) => {
			const folder = dirname(file);
			const name = basename(file);
			let watcher: FSWatcher | undefined;
			let identity = "";

			const folderIdentity = () => {
				try {
					const stats = statSync(folder);

					return `${stats.dev}:${stats.ino}`;
				} catch {
					return undefined;
				}
			};

			const close = () => {
				watcher?.close();
				watcher = undefined;
				watchers.delete(handle);
			};

			const lose = () => {
				close();
				check();
				startFallback(true);
			};

			const arm = () => {
				const armed = folderIdentity();

				if (armed === undefined) throw new Error(`Cannot watch missing folder ${folder}`);
				identity = armed;
				watcher = watch(folder, (_event, changed) => onEvent(changed));
				watcher.unref();
				watcher.on("error", lose);
				watchers.add(handle);
			};

			// WARNING: a watch follows the folder's inode on Linux: when the folder is renamed or replaced, rearm on the folder now at that path, or the exit record is never seen.
			const onEvent = (changed: string | null) => {
				if (settled) return;

				if (changed === null || changed === name) return check();

				if (folderIdentity() === identity) return;
				close();

				try {
					arm();
				} catch {
					return lose();
				}

				check();
			};

			const handle = { close };
			arm();

			return handle;
		};

		launcher = doneSentinelFile
			? followLauncher(doneSentinelFile, (state) => {
					if (state.kind !== "waiting") stopPreLinkWatch();
					check();
				})
			: undefined;

		if (signal.aborted) return onAbort();

		if (options.detach?.aborted) return onDetach();
		signal.addEventListener("abort", onAbort, { once: true });
		options.detach?.addEventListener("abort", onDetach, { once: true });

		try {
			watchFolderFor(`${sessionFile}.exit`);

			if (doneSentinelFile && launcher?.state().kind === "waiting") {
				sentinelWatcher = watchFolderFor(doneSentinelFile);
			}
		} catch {
			check();
			startFallback(true);
		}

		check();

		if (settled) return;

		if (!launcher) startFallback(true);
		else if (launcher.state().kind === "waiting") {
			graceTimer = setTimeout(() => startFallback(false), options.linkGraceMs ?? LAUNCHER_LINK_GRACE_MS);
			graceTimer.unref();
		}
	});
}
