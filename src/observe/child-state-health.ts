import type { ChildStateRead, ChildStateSnapshot } from "../child-state/child-state-sidecar.ts";
import type { RunningSubagent } from "../types.ts";

export interface ObservedPlace {
	path: string | undefined;
	alertsGoTo: string | undefined;
	exited: boolean;
}

export interface ObservedChild extends Pick<
	RunningSubagent,
	"id" | "name" | "agent" | "noSession" | "startTime" | "sessionFile"
> {
	mode: RunningSubagent["mode"] | undefined;
	place?: ObservedPlace;
}

export function childLabel(child: Pick<ObservedChild, "id" | "name">) {
	return `${child.name} [${child.id}]`;
}

export interface ProcessProbe {
	isProcessAlive(pid: number): boolean;
}

export interface ObservationClock extends ProcessProbe {
	now: number;
}

const EARLIER_RUN_SLACK_MS = 1000;

export type StateHealth =
	| { kind: "unknown"; reason: string }
	| { kind: "stale"; reason: string; state: ChildStateSnapshot }
	| { kind: "current"; state: ChildStateSnapshot };

export function stateHealth(child: ObservedChild, read: ChildStateRead, probe: ProcessProbe) {
	if (read.kind === "missing") {
		return {
			kind: "unknown",
			reason: "no state file yet: the child is starting, or observation is off in it",
		} satisfies StateHealth;
	}

	if (read.kind === "unreadable")
		return { kind: "unknown", reason: `state file unreadable: ${read.reason}` } satisfies StateHealth;
	const state = read.state;

	if (state.updatedAt < child.startTime - EARLIER_RUN_SLACK_MS) {
		return { kind: "stale", reason: "written by an earlier run of this session", state } satisfies StateHealth;
	}

	if (state.state !== "exited" && !probe.isProcessAlive(state.pid)) {
		return {
			kind: "stale",
			reason: `process ${state.pid} ended without recording its exit`,
			state,
		} satisfies StateHealth;
	}

	// WARNING: the ended member record wins over a pid that probes alive: the kernel reuses pids.
	if (state.state !== "exited" && child.place?.exited === true) {
		return {
			kind: "stale",
			reason: `its member record says it ended; process ${state.pid} recorded no exit`,
			state,
		} satisfies StateHealth;
	}

	return { kind: "current", state } satisfies StateHealth;
}

export function currentChildState(child: ObservedChild, read: ChildStateRead, probe: ProcessProbe) {
	const health = stateHealth(child, read, probe);

	return health.kind === "current" ? health.state : undefined;
}
