import type { JobState } from "../../runtime/background-jobs.ts";
import { jobRoute } from "./job-message-route.ts";

// WARNING: README (/jobs overlay) and the child state file both keep 5 ended jobs per member.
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
	  };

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

export function jobKey(job: Pick<ListedJob, "id" | "owner">) {
	return job.owner.kind === "own" ? `own/${job.id}` : `${job.owner.memberId}/${job.id}`;
}

// WARNING: a job from a stale state file is last known, never running: its member may have ended without recording it.
export function isRunning(job: ListedJob) {
	return job.state === "running" && (job.owner.kind === "own" || job.owner.lastKnown === undefined);
}

function shownJobs(jobs: readonly ListedJob[]) {
	const running = jobs.filter(isRunning).toSorted((a, b) => b.startedAt - a.startedAt);

	const ended = jobs
		.filter((job) => !isRunning(job))
		.toSorted((a, b) => (b.endedAt ?? b.startedAt) - (a.endedAt ?? a.startedAt))
		.slice(0, ENDED_JOBS_SHOWN);

	return [...running, ...ended];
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
	return job.owner.kind === "own" && job.state === "running" && !job.stopping;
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
	const message = jobRoute(job).kind === "none" ? [] : [{ key: "m", action: "message" }];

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
