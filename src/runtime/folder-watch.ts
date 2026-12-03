import { type FSWatcher, watch } from "node:fs";

export interface FolderWatch {
	sync(folders: Iterable<string>): boolean;
	close(): void;
}

export function watchFolders(onChange: (folder: string, name: string | null) => void) {
	const watchers = new Map<string, FSWatcher>();

	const open = (folder: string) => {
		const watcher = watch(folder, (_event, name) => onChange(folder, name));

		watcher.on("error", () => {
			watcher.close();

			if (watchers.get(folder) === watcher) watchers.delete(folder);
			onChange(folder, null);
		});
		watcher.unref();
		watchers.set(folder, watcher);
	};

	return {
		sync(folders) {
			const wanted = new Set(folders);

			for (const [folder, watcher] of watchers) {
				if (wanted.has(folder)) continue;
				watcher.close();
				watchers.delete(folder);
			}

			let complete = true;

			for (const folder of wanted) {
				if (watchers.has(folder)) continue;

				try {
					open(folder);
				} catch {
					complete = false;
				}
			}

			return complete;
		},
		close() {
			for (const watcher of watchers.values()) watcher.close();
			watchers.clear();
		},
	} satisfies FolderWatch;
}
