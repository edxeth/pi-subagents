import type { ChildCallStreak, ChildRunState, ChildStateSnapshot } from "../child-state/child-state-sidecar.ts";
import { formatCountingElapsed } from "../text/elapsed-format.ts";

const SAME_RESULT_SIGN = 3;

const SAME_FAILURE_SIGN = 3;

const SAME_RESULT_ALERT = 5;

const SAME_FAILURE_ALERT = 4;

const NO_ACTIVITY_MS = 60_000;

function thinkingScale(level: string | undefined) {
	switch (level) {
		case "medium":
			return 2;
		case "high":
			return 5;
		case "xhigh":
		case "max":
			return 10;
		default:
			return 1;
	}
}

const CONTEXT_SIGN_PERCENT = 90;

const IN_RUN_STATES: ReadonlySet<ChildRunState> = new Set([
	"starting",
	"waiting-model",
	"streaming",
	"tools",
	"compacting",
]);

function streakSign(streak: ChildCallStreak) {
	return streak.kind === "same-result"
		? `repeated ${streak.count}x: ${streak.name}`
		: `failing ${streak.count}x: ${streak.name}`;
}

export function stuckSigns(state: ChildStateSnapshot, now: number) {
	const signs: string[] = [];
	const streak = state.callStreak;

	if (streak && streak.count >= (streak.kind === "same-result" ? SAME_RESULT_SIGN : SAME_FAILURE_SIGN)) {
		signs.push(streakSign(streak));
	}

	const quietMs = now - state.lastActivityAt;
	const limitMs = NO_ACTIVITY_MS * thinkingScale(state.thinkingLevel);

	if (IN_RUN_STATES.has(state.state) && state.runningTools.length === 0 && quietMs > limitMs) {
		signs.push(`no activity ${formatCountingElapsed(quietMs / 1000)}`);
	}

	const percent = state.context?.percent;

	if (percent != null && percent >= CONTEXT_SIGN_PERCENT) signs.push(`context ${Math.round(percent)}%`);

	return signs;
}

export function attentionStreak(state: ChildStateSnapshot) {
	const streak = state.callStreak;

	if (!streak || !IN_RUN_STATES.has(state.state)) return undefined;

	return streak.count >= (streak.kind === "same-result" ? SAME_RESULT_ALERT : SAME_FAILURE_ALERT) ? streak : undefined;
}
