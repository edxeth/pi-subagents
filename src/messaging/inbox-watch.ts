import { type FSWatcher, watch } from "node:fs";

export const INBOX_POLL_INTERVAL_MS = 1000;

export interface InboxWatch {
	close(): void;
}

export function watchInboxFolder(inbox: string, onChange: () => void, onPoll: () => void, pollMs: number) {
	let watcher: FSWatcher | undefined = watch(inbox, onChange);

	// WARNING: the poll below delivers alone from here on: a watcher can fail for good (inotify limit, a removed folder).
	watcher.on("error", () => {
		watcher?.close();
		watcher = undefined;
	});
	watcher.unref();
	const poll = setInterval(onPoll, pollMs);
	poll.unref();

	return {
		close() {
			watcher?.close();
			watcher = undefined;
			clearInterval(poll);
		},
	} satisfies InboxWatch;
}
