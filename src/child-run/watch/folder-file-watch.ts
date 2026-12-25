import { type FSWatcher, statSync, watch } from "node:fs";
import { basename, dirname } from "node:path";

export interface FolderFileWatch {
	close(): void;
}

function folderIdentity(folder: string) {
	try {
		const stats = statSync(folder);

		return `${stats.dev}:${stats.ino}`;
	} catch {
		return undefined;
	}
}

export function watchFileInFolder(file: string, onChange: () => void, onLost: () => void) {
	const folder = dirname(file);
	const name = basename(file);
	let watcher: FSWatcher | undefined;
	let identity: string | undefined;

	const close = () => {
		watcher?.close();
		watcher = undefined;
	};

	const lose = () => {
		close();
		onLost();
	};

	const arm = () => {
		identity = folderIdentity(folder);

		if (identity === undefined) return false;

		try {
			watcher = watch(folder, (_event, changed) => onEvent(changed));
		} catch {
			// WARNING: the system refuses a watch when its watch or file limit is spent; the caller then polls.
			return false;
		}

		watcher.unref();
		watcher.on("error", lose);

		return true;
	};

	// WARNING: a watch follows the folder's inode on Linux: validate the folder's identity on every event (a self-rename can arrive without a name or with the record's name) and rearm on the folder now at that path, or the exit record is never seen.
	const onEvent = (changed: string | null) => {
		if (!watcher) return;

		if (folderIdentity(folder) === identity) {
			if (changed === null || changed === name) onChange();

			return;
		}

		close();

		if (arm()) onChange();
		else onLost();
	};

	if (!arm()) onLost();

	return { close } satisfies FolderFileWatch;
}
