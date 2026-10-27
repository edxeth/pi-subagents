import type { ChildCallStreak, ChildRunState, ChildStateSnapshot } from "../session/child-state-sidecar.ts";
import { formatElapsed } from "./elapsed-format.ts";

/** Identical calls in a row that show as a stuck sign. */
const SAME_RESULT_SIGN = 3;

const SAME_FAILURE_SIGN = 3;

/** Identical calls in a row that make the child need attention: the parent gets an alert. */
const SAME_RESULT_ALERT = 5;

const SAME_FAILURE_ALERT = 4;

/** No activity this long, in a run with no open tool call, shows as a sign; scaled by the thinking level. */
const NO_ACTIVITY_MS = 60_000;

/** Thinking takes longer before the first output; other levels scale 1x. `max` is above `xhigh`. */
function thinkingScale(level: string | undefined): number {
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

/** Context use, in percent, that shows as a sign. */
const CONTEXT_SIGN_PERCENT = 90;

/** States inside a run: an idle, reloading or exited child is not working, so it cannot be stuck. */
const IN_RUN_STATES: ReadonlySet<ChildRunState> = new Set([
	"starting",
	"waiting-model",
	"streaming",
	"tools",
	"compacting",
]);

function streakSign(streak: ChildCallStreak): string {
	return streak.kind === "same-result"
		? `repeated ${streak.count}x: ${streak.name}`
		: `failing ${streak.count}x: ${streak.name}`;
}

/**
 * Stuck signs of a child, as facts for its observer: the same call with the
 * same result 3 times in a row, the same call failing 3 times in a row, no
 * activity past 60 s in a run (2x, 5x, 10x for medium, high and xhigh
 * thinking) while no call is open, and context use at 90% or more. An open
 * call's age is information only, shown with the call, never a sign: a
 * codemode script or a sync wait on the child's own children is open for long.
 */
export function stuckSigns(state: ChildStateSnapshot, now: number): string[] {
	const signs: string[] = [];
	const streak = state.callStreak;

	if (streak && streak.count >= (streak.kind === "same-result" ? SAME_RESULT_SIGN : SAME_FAILURE_SIGN)) {
		signs.push(streakSign(streak));
	}

	const quietMs = now - state.lastActivityAt;
	const limitMs = NO_ACTIVITY_MS * thinkingScale(state.thinkingLevel);

	if (IN_RUN_STATES.has(state.state) && state.runningTools.length === 0 && quietMs > limitMs) {
		signs.push(`no activity ${formatElapsed(quietMs / 1000)}`);
	}

	const percent = state.context?.percent;

	if (percent != null && percent >= CONTEXT_SIGN_PERCENT) signs.push(`context ${Math.round(percent)}%`);

	return signs;
}

/**
 * The streak that makes a child in a run need attention: the same call and
 * result 5 times in a row, or the same call failing 4 times in a row. A child
 * whose run is over is not alerted on: its result arrives by itself.
 */
export function attentionStreak(state: ChildStateSnapshot): ChildCallStreak | undefined {
	const streak = state.callStreak;

	if (!streak || !IN_RUN_STATES.has(state.state)) return undefined;

	return streak.count >= (streak.kind === "same-result" ? SAME_RESULT_ALERT : SAME_FAILURE_ALERT) ? streak : undefined;
}
