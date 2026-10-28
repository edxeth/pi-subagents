/**
 * Watch the parent's presence while this member waits for its answer (ADR
 * 0006, "Questions"; issue 01 of the messaging follow-ups). The question's
 * path checks the parent once, when the child asks
 * (`src/runtime/parent-presence.ts`); a parent that exits under
 * `parent-close-policy: continue` or crashes after that would leave the child
 * waiting until its reply deadline. The watch polls the same evidence while
 * `subagent_wait_answer` runs (`src/tools/answer-wait-tool.ts`) and while an
 * interactive auto-exit child holds its pane (`src/tools/answer-hold.ts`),
 * and reports the parent gone after two readings in a row: one reading can
 * fall into the ownerless moment of a takeover, when the old owner's token is
 * out of the root-owner lock and the new owner's not yet in
 * (`src/session/root-owner.ts`). Two readings make that unlikely, not
 * impossible: a wait that ends in such a gap records "needs input", which the
 * process that took the session over reads, so nothing is lost.
 *
 * The timer is `unref()`'d: the wait's own deadline timer keeps a `pi -p`
 * child alive, and the TUI keeps an interactive one. The caller stops the
 * watch when its wait ends and at `session_shutdown`.
 *
 * Typebox-free: it runs in the child extension graph.
 */

/** How often the parent is checked; each check reads the tree directory once. */
const PARENT_PRESENCE_POLL_MS = 2000;

/** Readings in a row that find no running parent before the wait ends. */
const PARENT_GONE_READINGS = 2;

export interface ParentPresenceWatch {
	stop(): void;
}

/**
 * Call `onGone` once `parentGone()` has returned true `PARENT_GONE_READINGS`
 * times in a row, checked every `intervalMs`; a reading that finds the parent
 * resets the count. The watch stops itself before `onGone`.
 */
export function watchParentPresence(
	parentGone: () => boolean,
	onGone: () => void,
	intervalMs = PARENT_PRESENCE_POLL_MS,
): ParentPresenceWatch {
	let readings = 0;

	const timer = setInterval(() => {
		let gone: boolean;

		try {
			gone = parentGone();
		} catch (error) {
			// A timer callback has no caller to throw to; an uncaught error would end the session.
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

	return { stop: () => clearInterval(timer) };
}
