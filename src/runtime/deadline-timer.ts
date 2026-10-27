/**
 * A timer for an absolute instant, such as a question's reply deadline
 * (ticket 14). Node fires a `setTimeout` longer than about 24.8 days at once,
 * so a far deadline is reached in steps of at most that length.
 *
 * Typebox-free: it runs in the child extension graph.
 */

/** The longest delay `setTimeout` takes as given (2^31 - 1 ms). */
const MAX_TIMER_DELAY_MS = 2 ** 31 - 1;

export interface DeadlineTimer {
	clear(): void;
}

/**
 * Call `onDue` once at `deadlineAt` (epoch ms). `referenced` keeps the process
 * alive until then; otherwise the timer is `unref()`'d. The caller clears it
 * at `session_shutdown` either way.
 */
export function armDeadline(deadlineAt: number, onDue: () => void, referenced: boolean): DeadlineTimer {
	let timer: ReturnType<typeof setTimeout> | undefined;

	function arm() {
		const remaining = deadlineAt - Date.now();

		if (remaining <= 0) {
			timer = undefined;
			onDue();

			return;
		}

		timer = setTimeout(arm, Math.min(remaining, MAX_TIMER_DELAY_MS));

		if (!referenced) timer.unref();
	}

	timer = setTimeout(arm, Math.max(0, Math.min(deadlineAt - Date.now(), MAX_TIMER_DELAY_MS)));

	if (!referenced) timer.unref();

	return {
		clear() {
			clearTimeout(timer);
			timer = undefined;
		},
	};
}
