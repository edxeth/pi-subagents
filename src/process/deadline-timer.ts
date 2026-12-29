// WARNING: Node's timers stand still while a Linux computer sleeps, and a deadline is a time of day: a long wait looks at the clock again at this step.
export const LONGEST_CLOCK_STEP_MS = 15_000;

export interface DeadlineTimer {
	clear(): void;
}

export function armDeadline(deadlineAt: number, onDue: () => void, referenced: boolean, now = () => Date.now()) {
	let timer: ReturnType<typeof setTimeout> | undefined;

	const wait = () => {
		timer = setTimeout(look, Math.min(Math.max(0, deadlineAt - now()), LONGEST_CLOCK_STEP_MS));

		if (!referenced) timer.unref();
	};

	function look() {
		if (deadlineAt > now()) {
			wait();

			return;
		}

		timer = undefined;
		onDue();
	}

	wait();

	return {
		clear() {
			clearTimeout(timer);
			timer = undefined;
		},
	} satisfies DeadlineTimer;
}
