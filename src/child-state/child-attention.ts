import type { ChildCallStreak, ChildRunState, ChildStateSnapshot } from "./child-state-sidecar.ts";
import { formatCountingElapsed } from "../text/elapsed-format.ts";

const STREAK_COUNTS: Record<ChildCallStreak["kind"], { sign: number; alert: number }> = {
	"same-result": { sign: 3, alert: 5 },
	"same-failure": { sign: 3, alert: 4 },
};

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

export function inRun(state: ChildStateSnapshot) {
	return IN_RUN_STATES.has(state.state);
}

export function streakSign(streak: Pick<ChildCallStreak, "kind" | "count" | "name">) {
	return streak.kind === "same-result"
		? `repeated ${streak.count}x: ${streak.name}`
		: `failing ${streak.count}x: ${streak.name}`;
}

export function stuckSigns(state: ChildStateSnapshot, now: number) {
	const signs: string[] = [];
	const streak = state.callStreak;

	if (streak && streak.count >= STREAK_COUNTS[streak.kind].sign) signs.push(streakSign(streak));

	const quietMs = now - state.lastActivityAt;
	const limitMs = NO_ACTIVITY_MS * thinkingScale(state.thinkingLevel);

	if (inRun(state) && state.runningTools.length === 0 && quietMs > limitMs) {
		signs.push(`no activity ${formatCountingElapsed(quietMs / 1000)}`);
	}

	const percent = state.context?.percent;

	if (percent != null && percent >= CONTEXT_SIGN_PERCENT) signs.push(`context ${Math.round(percent)}%`);

	return signs;
}

export function attentionStreak(state: ChildStateSnapshot) {
	const streak = state.callStreak;

	if (!streak || !inRun(state)) return undefined;

	return streak.count >= STREAK_COUNTS[streak.kind].alert ? streak : undefined;
}
