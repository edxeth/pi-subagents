import type { JobState } from "../../runtime/background-jobs.ts";
import { jobRoute } from "./job-message-route.ts";

// WARNING: docs/background-jobs.md and the child state file both keep 5 ended jobs per member.
export const ENDED_JOBS_SHOWN = 5;

// WARNING: DESIGN.md "Layout": the split view starts at this width, the drill-in view below it.
const SPLIT_MIN_WIDTH = 100;

export type JobOwner =
	| { kind: "own" }
	| {
			kind: "member";
			memberId: string;
			name: string;
			agent: string | undefined;
			depth: number;
			path: readonly string[];
			// WARNING: the member's tree path (root/api-builder/seed-worker), which subagent_message takes as `to`; its name when the tree has no root.
			address: string;
			sessionFile: string;
			via: { memberId: string; name: string; running: boolean };
			lastKnown: string | undefined;
			// WARNING: the member's inbox, where its runtime writes the receipt of a background move.
			inbox: string;
	  };

// WARNING: a foreground bash call that still runs, listed above its member's jobs: for this session from the registry, for a subagent from the movable marker of its state file.
export interface ForegroundCall {
	callId: string;
	// WARNING: the run the call belongs to; undefined for a subagent's call, whose runs the state file does not count.
	runId: number | undefined;
	nested: boolean;
	// WARNING: the invocation nonce of the call this row shows; a move names it, so a later call that reuses the id moves nothing (review F3).
	invocation: string;
}

export interface ListedJob {
	id: string;
	title: string | undefined;
	command: string;
	state: JobState;
	startedAt: number;
	endedAt: number | undefined;
	timeLimitMs: number | undefined;
	exitCode: number | null | undefined;
	signal: string | undefined;
	error: string | undefined;
	logPath: string;
	stoppedByOperator: boolean;
	stopping: boolean;
	plainStop: boolean;
	stateTail: string | undefined;
	owner: JobOwner;
	foreground?: ForegroundCall;
}

export interface MemberJobs {
	owner: Extract<JobOwner, { kind: "member" }>;
	running: boolean;
	jobs: ListedJob[];
}

export interface JobGroup {
	owner: JobOwner;
	jobs: ListedJob[];
}

// WARNING: a foreground call's key holds its invocation nonce: a later call that reuses the id is another row, and a sheet never follows it (review F3).
export function jobKey(job: Pick<ListedJob, "id" | "owner" | "foreground">) {
	const id = job.foreground === undefined ? job.id : `call/${job.id}@${job.foreground.invocation}`;

	return job.owner.kind === "own" ? `own/${id}` : `${job.owner.memberId}/${id}`;
}

export function isForeground(job: ListedJob): job is ListedJob & { foreground: ForegroundCall } {
	return job.foreground !== undefined;
}

// WARNING: a job from a stale state file is last known, never running: its member may have ended without recording it.
export function isRunning(job: ListedJob) {
	return job.state === "running" && (job.owner.kind === "own" || job.owner.lastKnown === undefined);
}

function shownJobs(jobs: readonly ListedJob[]) {
	const calls = jobs.filter(isForeground).toSorted((a, b) => a.startedAt - b.startedAt);

	const running = jobs
		.filter((job) => isRunning(job) && !isForeground(job))
		.toSorted((a, b) => b.startedAt - a.startedAt);

	const ended = jobs
		.filter((job) => !isRunning(job) && !isForeground(job))
		.toSorted((a, b) => (b.endedAt ?? b.startedAt) - (a.endedAt ?? a.startedAt))
		.slice(0, ENDED_JOBS_SHOWN);

	return [...calls, ...running, ...ended];
}

export function jobGroups(own: readonly ListedJob[], members: readonly MemberJobs[]) {
	const groups: JobGroup[] = [];

	if (own.length > 0) groups.push({ owner: { kind: "own" }, jobs: shownJobs(own) });

	for (const member of members) {
		if (!member.running || member.jobs.length === 0) continue;
		groups.push({ owner: member.owner, jobs: shownJobs(member.jobs) });
	}

	return groups;
}

export function jobsLayout(width: number) {
	return width >= SPLIT_MIN_WIDTH ? "split" : "drill-in";
}

export function canStop(job: ListedJob) {
	return job.owner.kind === "own" && job.state === "running" && !job.stopping && !isForeground(job);
}

export type MoveRoute =
	| { kind: "own" }
	| { kind: "child"; to: string; name: string; inbox: string }
	| { kind: "none"; reason: string };

// WARNING: plan "Scope of the first version": only this session and a direct child take a move; a background letter is accepted only from the direct parent.
export function moveRoute(job: ListedJob) {
	const { owner } = job;

	if (!isForeground(job))
		return { kind: "none", reason: "only a foreground bash call can be moved" } satisfies MoveRoute;

	if (owner.kind === "own") return { kind: "own" } satisfies MoveRoute;

	if (owner.via.memberId !== owner.memberId) {
		return { kind: "none", reason: "only its direct parent can move a command" } satisfies MoveRoute;
	}

	return { kind: "child", to: owner.memberId, name: owner.name, inbox: owner.inbox } satisfies MoveRoute;
}

function messageHint(job: ListedJob) {
	return isForeground(job) || jobRoute(job).kind === "none" ? [] : [{ key: "m", action: "message" }];
}

function moveHint(job: ListedJob) {
	if (!isForeground(job)) return [];
	const route = moveRoute(job);

	return route.kind === "none" ? [{ key: "", action: route.reason }] : [{ key: "b", action: "background" }];
}

export type JobsScreen = "list" | "split" | "job";

export interface KeyHint {
	key: string;
	action: string;
}

export function jobKeys(
	screen: JobsScreen,
	job: ListedJob | undefined,
	view: { commandCut: boolean; paused: boolean },
) {
	if (job === undefined) return [{ key: "Esc", action: "close" }] satisfies KeyHint[];
	const stop = canStop(job) ? [{ key: "k", action: "stop" }] : [];
	const message = [...messageHint(job), ...moveHint(job)];

	if (screen === "job") {
		return [
			{ key: "↑↓", action: "scroll" },
			...(view.paused ? [{ key: "End", action: "follow" }] : []),
			...(view.commandCut ? [{ key: "ctrl+o", action: "command" }] : []),
			...stop,
			...message,
			{ key: "Esc", action: "back" },
		] satisfies KeyHint[];
	}

	if (screen === "split") {
		return [
			{ key: "↑↓", action: "select" },
			{ key: "PgUp/PgDn", action: "scroll" },
			{ key: "Enter", action: "full view" },
			...stop,
			...message,
			{ key: "Esc", action: "close" },
		] satisfies KeyHint[];
	}

	return [
		{ key: "↑↓", action: "select" },
		{ key: "Enter", action: "open" },
		...stop,
		...message,
		{ key: "Esc", action: "close" },
	] satisfies KeyHint[];
}
