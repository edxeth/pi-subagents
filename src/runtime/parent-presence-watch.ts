const PARENT_PRESENCE_POLL_MS = 2000;

const PARENT_GONE_READINGS = 2;

export interface ParentPresenceWatch {
	stop(): void;
}

export function watchParentPresence(
	parentGone: () => boolean,
	onGone: () => void,
	intervalMs = PARENT_PRESENCE_POLL_MS,
) {
	let readings = 0;

	const timer = setInterval(() => {
		let gone: boolean;

		try {
			gone = parentGone();
		} catch (error) {
			console.error(`pi-subagents: checking the parent's presence during the wait failed: ${String(error)}`);

			return;
		}

		if (!gone) {
			readings = 0;

			return;
		}

		readings += 1;

		if (readings < PARENT_GONE_READINGS) return;
		clearInterval(timer);
		onGone();
	}, intervalMs);

	timer.unref();

	return { stop: () => clearInterval(timer) } satisfies ParentPresenceWatch;
}
