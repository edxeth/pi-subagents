import type { JobState } from "../background-jobs.ts";
import { type ChildStateSnapshot, RECORDED_FINISHED_JOBS } from "../../child-state/child-state-sidecar.ts";
import { inlinePlain } from "../../text/plain-text.ts";

// WARNING: DESIGN.md "Layout": the split view starts at this width, the drill-in view below it.
const SPLIT_MIN_WIDTH = 100;

export interface MemberOwner {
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
}

// WARNING: what the overlay needs of one running member; src/subagents.ts passes in the reader, which src/observe owns.
export interface MemberState {
	owner: MemberOwner;
	state: ChildStateSnapshot;
}

export type ReadMemberStates = (env: NodeJS.ProcessEnv, sessionFile: string | undefined) => MemberState[];

export type JobOwner = { kind: "own" } | MemberOwner;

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
	owner: MemberOwner;
	jobs: ListedJob[];
}

export interface JobGroup {
	owner: JobOwner;
	jobs: ListedJob[];
}

const OWN_KEY_PREFIX = "own/";

export function ownJobKey(id: string) {
	return `${OWN_KEY_PREFIX}${id}`;
}

export function isOwnJobKey(key: string) {
	return key.startsWith(OWN_KEY_PREFIX);
}

// WARNING: a foreground call's key holds its invocation nonce: a later call that reuses the id is another row, and a sheet never follows it (review F3).
export function jobKey(job: Pick<ListedJob, "id" | "owner" | "foreground">) {
	const id = job.foreground === undefined ? job.id : `call/${job.id}@${job.foreground.invocation}`;

	return job.owner.kind === "own" ? ownJobKey(id) : `${job.owner.memberId}/${id}`;
}

export function isForeground(job: ListedJob): job is ListedJob & { foreground: ForegroundCall } {
	return job.foreground !== undefined;
}

// WARNING: a job from a stale state file is last known, never running: its member may have ended without recording it.
export function isRunning(job: ListedJob) {
	return job.state === "running" && (job.owner.kind === "own" || job.owner.lastKnown === undefined);
}

export function isLastKnown(job: ListedJob) {
	return job.state === "running" && !isRunning(job);
}

// WARNING: README (/jobs overlay): as many ended jobs per member as a child state file keeps, for this session too.
function shownJobs(jobs: readonly ListedJob[]) {
	const calls = jobs.filter(isForeground).toSorted((a, b) => a.startedAt - b.startedAt);

	const running = jobs
		.filter((job) => isRunning(job) && !isForeground(job))
		.toSorted((a, b) => b.startedAt - a.startedAt);

	const ended = jobs
		.filter((job) => !isRunning(job) && !isForeground(job))
		.toSorted((a, b) => (b.endedAt ?? b.startedAt) - (a.endedAt ?? a.startedAt))
		.slice(0, RECORDED_FINISHED_JOBS);

	return [...calls, ...running, ...ended];
}

export function jobGroups(own: readonly ListedJob[], members: readonly MemberJobs[]) {
	const groups: JobGroup[] = [];

	if (own.length > 0) groups.push({ owner: { kind: "own" }, jobs: shownJobs(own) });

	for (const member of members) {
		if (member.jobs.length > 0) groups.push({ owner: member.owner, jobs: shownJobs(member.jobs) });
	}

	return groups;
}

export function jobsLayout(width: number) {
	return width >= SPLIT_MIN_WIDTH ? "split" : "drill-in";
}

export function canStop(job: ListedJob) {
	return job.owner.kind === "own" && job.state === "running" && !job.stopping && !isForeground(job);
}

function isDirectChild(owner: MemberOwner) {
	return owner.via.memberId === owner.memberId;
}

export type JobRoute =
	| { kind: "own"; label: string }
	| { kind: "child"; to: string; label: string }
	| { kind: "relay"; to: string; label: string; member: { address: string; name: string } }
	| { kind: "none"; label: string; reason: string };

export function jobRoute(job: ListedJob) {
	const { owner } = job;

	if (owner.kind === "own") return { kind: "own", label: "this session" } satisfies JobRoute;
	const name = inlinePlain(owner.name);

	if (owner.lastKnown !== undefined) {
		return {
			kind: "none",
			label: name,
			reason: `${name}'s jobs are last known: ${inlinePlain(owner.lastKnown)}`,
		} satisfies JobRoute;
	}

	if (isDirectChild(owner)) return { kind: "child", to: owner.memberId, label: name } satisfies JobRoute;
	const via = inlinePlain(owner.via.name);

	if (!owner.via.running) {
		return {
			kind: "none",
			label: via,
			reason: `${via} has ended, so no member on the branch can pass it to ${name}`,
		} satisfies JobRoute;
	}

	return {
		kind: "relay",
		to: owner.via.memberId,
		label: via,
		member: { address: inlinePlain(owner.address), name },
	} satisfies JobRoute;
}

export type MoveRoute = { kind: "own" } | { kind: "child"; member: MemberOwner } | { kind: "none"; reason: string };

// WARNING: plan "Scope of the first version": only this session and a direct child take a move; a background letter is accepted only from the direct parent.
export function moveRoute(owner: JobOwner) {
	if (owner.kind === "own") return { kind: "own" } satisfies MoveRoute;

	return isDirectChild(owner)
		? ({ kind: "child", member: owner } satisfies MoveRoute)
		: ({ kind: "none", reason: "only its direct parent can move a command" } satisfies MoveRoute);
}

function messageHint(job: ListedJob) {
	return isForeground(job) || jobRoute(job).kind === "none" ? [] : [{ key: "m", action: "message" }];
}

function moveHint(job: ListedJob) {
	if (!isForeground(job)) return [];
	const route = moveRoute(job.owner);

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
