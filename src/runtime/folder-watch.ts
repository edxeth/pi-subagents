import { type FSWatcher, statSync, watch } from "node:fs";

export interface FolderWatch {
	sync(folders: Iterable<string>): boolean;
	close(): void;
}

interface LiveWatch {
	revalidate(): void;
}

// WARNING: a folder above a watched one replaced sends the watched folder no event; every sync and revalidateFolderWatches() check them all.
const liveWatches = new Set<LiveWatch>();

export function revalidateFolderWatches() {
	for (const live of liveWatches) live.revalidate();
}

interface WatchedFolder {
	watcher: FSWatcher;
	identity: string;
}

function folderIdentity(folder: string) {
	try {
		const stats = statSync(folder, { throwIfNoEntry: false });

		return stats?.isDirectory() ? `${stats.dev}:${stats.ino}` : undefined;
	} catch {
		return undefined;
	}
}

// WARNING: a watch follows the folder object, not its path; onChange(folder, null) says the path now names another folder or none, so sync again and read everything.
export function watchFolders(onChange: (folder: string, name: string | null) => void) {
	const watched = new Map<string, WatchedFolder>();

	const forget = (folder: string, entry: WatchedFolder) => {
		entry.watcher.close();

		if (watched.get(folder) === entry) watched.delete(folder);
	};

	const lost = (folder: string, entry: WatchedFolder) => {
		forget(folder, entry);
		onChange(folder, null);
	};

	const open = (folder: string) => {
		const identity = folderIdentity(folder);

		if (identity === undefined) return false;

		const entry: WatchedFolder = {
			identity,
			watcher: watch(folder, (event, name) => {
				if (event === "rename" && folderIdentity(folder) !== entry.identity) lost(folder, entry);
				else onChange(folder, name);
			}),
		};

		entry.watcher.on("error", () => lost(folder, entry));
		entry.watcher.unref();

		if (folderIdentity(folder) !== identity) {
			entry.watcher.close();

			return false;
		}

		watched.set(folder, entry);

		return true;
	};

	const live: LiveWatch = {
		revalidate() {
			for (const [folder, entry] of watched) if (folderIdentity(folder) !== entry.identity) lost(folder, entry);
		},
	};

	liveWatches.add(live);

	return {
		sync(folders) {
			for (const other of liveWatches) if (other !== live) other.revalidate();
			liveWatches.add(live);

			const wanted = new Set(folders);

			for (const [folder, entry] of watched) {
				if (wanted.has(folder) && folderIdentity(folder) === entry.identity) continue;
				forget(folder, entry);
			}

			let complete = true;

			for (const folder of wanted) {
				if (watched.has(folder)) continue;

				try {
					if (!open(folder)) complete = false;
				} catch {
					complete = false;
				}
			}

			return complete;
		},
		close() {
			liveWatches.delete(live);

			for (const entry of watched.values()) entry.watcher.close();
			watched.clear();
		},
	} satisfies FolderWatch;
}
