import type { LimitMessage } from "./limit-message.ts";

export type RunPhase = "idle" | "waiting-model" | "streaming" | "tools" | "compacting";

export interface TrackedCall {
	name: string;
	args: string;
	startedAt: number;
	parentId: string | undefined;
	outputAt?: number;
	// WARNING: how far this call's output alone has moved the idle clock (ADR 0012); it never goes back, also not when other activity follows.
	outputCreditMs: number;
}

export interface JobWakeUps {
	count: number;
	outputAt?: number;
}

export interface ChildLimitsState {
	clockFrom: number;
	phase: RunPhase;
	inRun: boolean;
	inLoop: boolean;
	promptOpen: boolean;
	calls: Map<string, TrackedCall>;
	requestQuietSince: number;
	silentRequests: number;
	jobs: Map<string, JobWakeUps>;
	signsWithheld: boolean;
	warned: boolean;
	report?: { message: LimitMessage; asked: boolean };
}

declare global {
	var piSubagentsChildLimitsV1: ChildLimitsState | undefined;
}

function emptyState(now: number) {
	const state: ChildLimitsState = {
		clockFrom: now,
		phase: "idle",
		inRun: false,
		inLoop: false,
		promptOpen: false,
		calls: new Map(),
		requestQuietSince: now,
		silentRequests: 0,
		jobs: new Map(),
		signsWithheld: false,
		warned: false,
	};

	return state;
}

export function childLimitsState(now: number) {
	return (globalThis.piSubagentsChildLimitsV1 ??= emptyState(now));
}

export function reportPhaseStarted() {
	return globalThis.piSubagentsChildLimitsV1?.report !== undefined;
}

// WARNING: another session of this process (/new, /resume) keeps the wake-up counts and the report phase: the jobs and the whole-run limit belong to the process.
export function startSessionState(state: ChildLimitsState, now: number) {
	state.clockFrom = now;
	state.phase = "idle";
	state.inRun = false;
	state.inLoop = false;
	state.promptOpen = false;
	state.calls.clear();
	state.requestQuietSince = now;
	state.silentRequests = 0;
	state.signsWithheld = false;
}
