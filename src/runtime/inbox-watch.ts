import { type FSWatcher, watch } from "node:fs";

export interface InboxWatch {
	close(): void;
}

export function watchInboxFolder(inbox: string, onChange: () => void, onPoll: () => void, pollMs: number) {
	let watcher: FSWatcher | undefined = watch(inbox, onChange);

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
