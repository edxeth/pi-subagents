import { type FSWatcher, watch } from "node:fs";

export interface InboxWatch {
	close(): void;
}

/**
 * Watch an inbox folder for a receiver (`message-receiver.ts`): a folder
 * watcher, dropped when the folder cannot be watched, and a backstop poll that
 * runs either way. Both handles are unref'd, so they never keep a `pi -p`
 * process alive; `close` ends both.
 */
export function watchInboxFolder(inbox: string, onChange: () => void, onPoll: () => void, pollMs: number): InboxWatch {
	let watcher: FSWatcher | undefined = watch(inbox, onChange);

	watcher.on("error", () => {
		// The inbox was removed or cannot be watched; the poll still runs.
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
	};
}
