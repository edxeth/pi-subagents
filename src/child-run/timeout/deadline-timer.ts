const MAX_TIMER_DELAY_MS = 2 ** 31 - 1;

export interface DeadlineTimer {
	clear(): void;
}

export function armDeadline(deadlineAt: number, onDue: () => void, referenced: boolean) {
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
	} satisfies DeadlineTimer;
}
