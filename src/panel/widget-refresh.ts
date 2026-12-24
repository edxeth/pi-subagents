import { basename, dirname, join } from "node:path";
import { type FolderWatch, revalidateFolderWatches, watchFolders } from "../session/folder-watch.ts";

const CHANGE_SETTLE_MS = 50;

const UNWATCHED_RETRY_MS = 1000;

interface WidgetRefresh {
	watch(files: readonly string[]): void;
	armLabelChange(at: number): void;
	stop(): void;
}

export function createWidgetRefresh(onChange: () => void, onLabelChange: () => void) {
	let folders: FolderWatch | undefined;
	let watchedFiles = new Set<string>();
	let changeTimer: ReturnType<typeof setTimeout> | undefined;
	let retryTimer: ReturnType<typeof setTimeout> | undefined;
	let labelTimer: ReturnType<typeof setTimeout> | undefined;

	const scheduleChange = () => {
		if (changeTimer) return;

		changeTimer = setTimeout(() => {
			changeTimer = undefined;
			onChange();
		}, CHANGE_SETTLE_MS);
		changeTimer.unref();
	};

	return {
		watch(files) {
			watchedFiles = new Set(files.map((file) => join(dirname(file), basename(file))));

			folders ??= watchFolders((folder, name) => {
				if (name === null || watchedFiles.has(join(folder, name))) scheduleChange();
			});

			if (folders.sync(files.map((file) => dirname(file)))) {
				clearTimeout(retryTimer);
				retryTimer = undefined;

				return;
			}

			retryTimer ??= setTimeout(() => {
				retryTimer = undefined;
				onChange();
			}, UNWATCHED_RETRY_MS);
			retryTimer.unref();
		},
		armLabelChange(at) {
			clearTimeout(labelTimer);
			labelTimer = undefined;

			if (!Number.isFinite(at)) return;

			labelTimer = setTimeout(
				() => {
					labelTimer = undefined;
					// WARNING: the label redraw is the one wake an idle parent has when a folder above a watched one is replaced.
					revalidateFolderWatches();
					onLabelChange();
				},
				Math.max(0, at - Date.now()),
			);
			labelTimer.unref();
		},
		stop() {
			folders?.close();
			folders = undefined;
			watchedFiles = new Set();
			clearTimeout(changeTimer);
			clearTimeout(retryTimer);
			clearTimeout(labelTimer);
			changeTimer = undefined;
			retryTimer = undefined;
			labelTimer = undefined;
		},
	} satisfies WidgetRefresh;
}
