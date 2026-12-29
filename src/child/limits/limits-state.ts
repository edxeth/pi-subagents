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
	operatorHolds: boolean;
	calls: Map<string, TrackedCall>;
	requestQuietSince: number;
	silentRequests: number;
	// WARNING: limits in a row in a state without a call, a request or a job of its own (a compaction, a pause of Pi, a slow handler); only completed work ends the count, so a compaction that hangs again after its cancel goes on counting.
	stillLimits: number;
	// WARNING: work of the session that belongs to no run: its abort has no settle.
	outsideRun?: "compaction" | "branch-summary";
	cancelledCompaction?: LimitMessage;
	jobs: Map<string, JobWakeUps>;
	signsWithheld: boolean;
	warned: boolean;
	report?: { message: LimitMessage; asked: boolean; openQuestion: string | undefined };
}

declare global {
	var piSubagentsChildLimitsV2: ChildLimitsState | undefined;
}

function emptyState(now: number) {
	const state: ChildLimitsState = {
		clockFrom: now,
		phase: "idle",
		inRun: false,
		inLoop: false,
		promptOpen: false,
		operatorHolds: false,
		calls: new Map(),
		requestQuietSince: now,
		silentRequests: 0,
		stillLimits: 0,
		jobs: new Map(),
		signsWithheld: false,
		warned: false,
	};

	return state;
}

export function childLimitsState(now: number) {
	return (globalThis.piSubagentsChildLimitsV2 ??= emptyState(now));
}

export function reportPhaseStarted() {
	return globalThis.piSubagentsChildLimitsV2?.report !== undefined;
}

// WARNING: auto-exit reports each takeover and release here, because its own flag does not survive a /reload.
export function noteOperatorHold(holds: boolean) {
	const state = globalThis.piSubagentsChildLimitsV2;

	if (state) state.operatorHolds = holds;
}

export function operatorHoldsPane() {
	return globalThis.piSubagentsChildLimitsV2?.operatorHolds === true;
}

// WARNING: another session of this process (/new, /resume) keeps the wake-up counts and the report phase: the jobs and the whole-run limit belong to the process.
export function startSessionState(state: ChildLimitsState, now: number) {
	state.clockFrom = now;
	state.phase = "idle";
	state.inRun = false;
	state.inLoop = false;
	state.promptOpen = false;
	state.operatorHolds = false;
	state.calls.clear();
	state.requestQuietSince = now;
	state.silentRequests = 0;
	state.stillLimits = 0;
	state.outsideRun = undefined;
	state.cancelledCompaction = undefined;
	state.signsWithheld = false;
}
