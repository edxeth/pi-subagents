import { LONGEST_CLOCK_STEP_MS } from "../process/deadline-timer.ts";

const MS_PER_SECOND = 1000;

const LONGEST_REPORT_PHASE_MS = 120_000;

const LONGEST_SIGN_OF_LIFE_MARGIN_MS = 60_000;

const SHARE_OF_LIMIT = 0.2;

function shareOfLimit(limitSeconds: number, longestMs: number) {
	return Math.min(longestMs, limitSeconds * MS_PER_SECOND * SHARE_OF_LIMIT);
}

export function timeLimitAt(startedAt: number, timeoutSeconds: number) {
	return startedAt + timeoutSeconds * MS_PER_SECOND;
}

// WARNING: the child enters its report phase and the parent judges the run's end by this one instant (ADR 0012): never compute it a second way.
export function reportPhaseStartsAt(startedAt: number, timeoutSeconds: number) {
	return timeLimitAt(startedAt, timeoutSeconds) - shareOfLimit(timeoutSeconds, LONGEST_REPORT_PHASE_MS);
}

// WARNING: the child looks at the time of day at least this often, and after a computer slept the parent gives it longer than one step to sign (ADR 0012); half the limit keeps a short limit's step before the parent's stop.
export function childClockStepMs(idleTimeoutSeconds: number | null) {
	return idleTimeoutSeconds === null
		? LONGEST_CLOCK_STEP_MS
		: Math.min(LONGEST_CLOCK_STEP_MS, (idleTimeoutSeconds * MS_PER_SECOND) / 2);
}

export function idleLimitAt(quietSince: number, idleTimeoutSeconds: number) {
	return quietSince + idleTimeoutSeconds * MS_PER_SECOND;
}

// WARNING: the margin is the child's time to act on its own idle limit first; without it the parent alerts about a child that is just waking up.
export function signOfLifeDueAt(lastSignAt: number, idleTimeoutSeconds: number) {
	return idleLimitAt(lastSignAt, idleTimeoutSeconds) + shareOfLimit(idleTimeoutSeconds, LONGEST_SIGN_OF_LIFE_MARGIN_MS);
}
