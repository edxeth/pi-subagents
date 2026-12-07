import { closeSync, fstatSync, openSync, readSync } from "node:fs";
import { type BackgroundJob, honorsOperatorStop, listJobs } from "../../runtime/background-jobs.ts";
import { type ProcessProbe, stateHealth } from "../../runtime/child-state-health.ts";
import { closeJobLog, openJobLog, readLogBytes } from "../../runtime/job-log-file.ts";
import { unfinishedTail } from "../../runtime/job-log-text.ts";
import { childJobLogPlace } from "../../runtime/job-log-place.ts";
import { loadObserverTree, observedMember } from "../../runtime/observable-descendants.ts";
import { isPidAlive } from "../../runtime/pid-liveness.ts";
import { type TreeMember, treePath } from "../../runtime/tree-view.ts";
import { listForegroundCalls } from "../../runtime/foreground-bash-calls.ts";
import {
	type ChildJob,
	type ChildRunningTool,
	type ChildStateSnapshot,
	readChildStateSidecar,
} from "../../session/child-state-sidecar.ts";
import { isJsonObject, parseJson, readJsonString } from "../../session/session-json.ts";
import type { JobOwner, ListedJob, MemberJobs } from "./jobs-tree.ts";

// WARNING: the job view reads at most this much of a log's end; it says so when earlier lines exist.
const LOG_VIEW_BYTES = 64 * 1024;

const NEWLINE = 0x0a;

const CR = 0x0d;

export type LogSnapshot =
	| {
			kind: "lines";
			lines: string[];
			// WARNING: the byte offset just past each line in the log file; undefined for the state file's tail.
			ends: number[] | undefined;
			// WARNING: the byte offset the window starts at, and the log's size when it was read; undefined for the state file's tail.
			from: number | undefined;
			size: number | undefined;
			earlier: boolean;
	  }
	| { kind: "unavailable"; reason: string };

function ownListedJob(job: BackgroundJob) {
	return {
		id: job.id,
		title: job.title,
		command: job.command,
		state: job.state,
		startedAt: job.startedAt,
		endedAt: job.endedAt,
		timeLimitMs: job.timeLimitMs,
		exitCode: job.exitCode,
		signal: job.signal,
		error: job.error,
		logPath: job.logPath,
		stoppedByOperator: job.operatorStop !== undefined,
		stopping: job.state === "running" && job.stopRequested !== undefined,
		plainStop: !honorsOperatorStop(job.id),
		stateTail: undefined,
		owner: { kind: "own" },
	} satisfies ListedJob;
}

function childListedJob(job: ChildJob, owner: Extract<JobOwner, { kind: "member" }>) {
	return {
		id: job.id,
		title: job.title,
		command: job.command,
		state: job.state,
		startedAt: job.startedAt,
		endedAt: job.endedAt,
		timeLimitMs: undefined,
		exitCode: job.exitCode,
		signal: job.signal,
		error: job.error,
		logPath: job.logPath,
		stoppedByOperator: false,
		stopping: false,
		plainStop: true,
		stateTail: job.output,
		owner,
	} satisfies ListedJob;
}

function callRow(
	call: { callId: string; command: string; startedAt: number; invocation: string },
	owner: JobOwner,
	more: { runId: number | undefined; nested: boolean; timeLimitMs: number | undefined; tail: string | undefined },
) {
	return {
		id: call.callId,
		title: undefined,
		command: call.command,
		state: "running",
		startedAt: call.startedAt,
		endedAt: undefined,
		timeLimitMs: more.timeLimitMs,
		exitCode: undefined,
		signal: undefined,
		error: undefined,
		logPath: "",
		stoppedByOperator: false,
		stopping: false,
		plainStop: true,
		stateTail: more.tail,
		owner,
		foreground: { callId: call.callId, runId: more.runId, nested: more.nested, invocation: call.invocation },
	} satisfies ListedJob;
}

function ownForegroundCalls() {
	return listForegroundCalls().map((call) =>
		callRow(
			call,
			{ kind: "own" },
			{
				runId: call.runId,
				nested: call.parentId !== undefined,
				timeLimitMs: undefined,
				tail: undefined,
			},
		),
	);
}

export function ownJobs() {
	const listed: ListedJob[] = [...ownForegroundCalls(), ...listJobs().map(ownListedJob)];

	return listed;
}

const COMMAND_FIELD = /"command"\s*:\s*"((?:[^"\\]|\\.)*)/;

// WARNING: the state file keeps a call's arguments cut to 2 KB, which can end inside the command: what was kept is shown, never more.
function jsonOrUndefined(text: string) {
	try {
		return parseJson(text);
	} catch {
		return undefined;
	}
}

export function commandOfArgs(args: string) {
	const parsed = jsonOrUndefined(args);

	if (parsed !== undefined) return isJsonObject(parsed) ? readJsonString(parsed.command) : undefined;
	const kept = COMMAND_FIELD.exec(args)?.[1];

	if (kept === undefined) return undefined;

	// WARNING: the cut can split an escape: one character less is tried until the kept part decodes.
	for (let end = kept.length; end > 0; end--) {
		const value = readJsonString(jsonOrUndefined(`"${kept.slice(0, end)}"`));

		if (value !== undefined) return `${value}…`;
	}

	return "…";
}

function memberCalls(state: ChildStateSnapshot, owner: Extract<JobOwner, { kind: "member" }>) {
	return state.runningTools.flatMap((tool: ChildRunningTool) => {
		const invocation = tool.movable;
		const command = invocation !== undefined && tool.name === "bash" ? commandOfArgs(tool.args) : undefined;

		if (command === undefined || invocation === undefined) return [];

		return [
			callRow({ callId: tool.id, command, startedAt: tool.startedAt, invocation }, owner, {
				runId: undefined,
				nested: tool.parentId !== undefined,
				timeLimitMs: tool.declaredLimitMs,
				tail: tool.output,
			}),
		];
	});
}

function byCodePoint(a: string, b: string) {
	return a < b ? -1 : a > b ? 1 : 0;
}

const LIVE_PROCESSES: ProcessProbe = { isProcessAlive: isPidAlive };

// WARNING: the walk crosses finished members (a child can outlive its parent) but lists running ones only, with the health check subagent_status uses.
export function memberJobs(env: NodeJS.ProcessEnv, sessionFile: string | undefined, probe = LIVE_PROCESSES) {
	const tree = loadObserverTree(env, sessionFile, new Map());

	if (!tree) return [];
	const members = tree.view.members.filter((member) => !member.verifier);
	const out: MemberJobs[] = [];

	const visit = (
		parent: TreeMember,
		depth: number,
		via: { memberId: string; name: string; running: boolean } | undefined,
		path: readonly string[],
	) => {
		const children = members
			.filter((candidate) => candidate.parentInbox === parent.inbox && candidate.id !== parent.id)
			.toSorted((a, b) => byCodePoint(a.name, b.name) || byCodePoint(a.id, b.id));

		for (const member of children) {
			const branch = via ?? { memberId: member.id, name: member.name, running: member.running };
			const memberPath = [...path, member.name];

			if (!member.running) {
				visit(member, depth, branch, memberPath);
				continue;
			}

			const observed = observedMember(tree, member);

			if (observed !== undefined) {
				const health = stateHealth(observed, readChildStateSidecar(observed.sessionFile), probe);

				if (health.kind !== "unknown") {
					const owner = {
						kind: "member",
						memberId: member.id,
						name: member.name,
						agent: member.agent,
						depth,
						path: memberPath,
						address: treePath(tree.view.members, member) ?? member.name,
						sessionFile: observed.sessionFile,
						via: branch,
						lastKnown: health.kind === "stale" ? health.reason : undefined,
						inbox: member.inbox,
					} satisfies JobOwner;

					// WARNING: a stale state file offers no foreground call: its member may have ended the call without recording it.
					const calls = owner.lastKnown === undefined ? memberCalls(health.state, owner) : [];

					out.push({
						owner,
						running: true,
						jobs: [...calls, ...(health.state.jobs ?? []).map((job) => childListedJob(job, owner))],
					});
				}
			}

			visit(member, depth + 1, branch, memberPath);
		}
	};

	visit(tree.view.self, 1, undefined, []);

	return out;
}

// WARNING: a window that starts inside the log drops its first, partial line; a running job's unfinished last character waits for the next read.
function windowLines(window: Buffer, from: number, size: number, ended: boolean) {
	const stop = ended ? window.length : window.length - unfinishedTail(window);
	let start = 0;

	if (from > 0) {
		const first = window.indexOf(NEWLINE);

		start = first === -1 || first >= stop ? stop : first + 1;
	}

	const lines: string[] = [];
	const ends: number[] = [];

	while (start < stop) {
		const newline = window.indexOf(NEWLINE, start);
		const end = newline === -1 || newline >= stop ? stop : newline;
		const textEnd = end > start && window[end - 1] === CR ? end - 1 : end;

		lines.push(window.subarray(start, textEnd).toString("utf8"));
		ends.push(from + (newline === end ? end + 1 : end));
		start = end + 1;
	}

	return { kind: "lines", lines, ends, from, size, earlier: from > 0 } satisfies LogSnapshot;
}

function ownLog(job: ListedJob) {
	let fd: number;

	try {
		fd = openSync(job.logPath, "r");
	} catch (error) {
		if (error instanceof Error && "code" in error && error.code === "ENOENT") {
			return { kind: "lines", lines: [], ends: [], from: 0, size: 0, earlier: false } satisfies LogSnapshot;
		}

		return {
			kind: "unavailable",
			reason: error instanceof Error ? error.message : String(error),
		} satisfies LogSnapshot;
	}

	try {
		const stat = fstatSync(fd);

		if (!stat.isFile()) return { kind: "unavailable", reason: "not a regular file" } satisfies LogSnapshot;
		const from = Math.max(0, stat.size - LOG_VIEW_BYTES);
		const window = Buffer.alloc(stat.size - from);
		const read = readSync(fd, window, 0, window.length, from);

		return windowLines(window.subarray(0, read), from, from + read, job.state !== "running");
	} catch (error) {
		return {
			kind: "unavailable",
			reason: error instanceof Error ? error.message : String(error),
		} satisfies LogSnapshot;
	} finally {
		closeSync(fd);
	}
}

function stateTailLines(tail: string | undefined) {
	const text = (tail ?? "").replace(/\n$/, "");

	return {
		kind: "lines",
		lines: text === "" ? [] : text.split("\n").map((line) => line.replace(/\r$/, "")),
		ends: undefined,
		from: undefined,
		size: undefined,
		earlier: false,
	} satisfies LogSnapshot;
}

function childLog(job: ListedJob, sessionFile: string) {
	const place = childJobLogPlace(sessionFile, job);

	if (place.kind === "refused") return stateTailLines(job.stateTail);
	const opened = openJobLog(place.log);

	if (opened.kind !== "ok") return stateTailLines(job.stateTail);

	try {
		const from = Math.max(0, opened.log.size - LOG_VIEW_BYTES);
		const window = readLogBytes(opened.log, from, LOG_VIEW_BYTES);

		return windowLines(window, from, from + window.length, job.state !== "running");
	} catch (error) {
		return {
			kind: "unavailable",
			reason: error instanceof Error ? error.message : String(error),
		} satisfies LogSnapshot;
	} finally {
		closeJobLog(opened.log);
	}
}

// WARNING: what a message says about the log: its newest lines, or which of the three ways it has none (README, exec_command).
export type LogEvidence =
	| { kind: "lines"; lines: readonly string[] }
	| { kind: "empty" }
	| { kind: "no-line" }
	| { kind: "unavailable"; reason: string };

export function logEvidence(log: LogSnapshot, count: number) {
	if (log.kind === "unavailable") return { kind: "unavailable", reason: log.reason } satisfies LogEvidence;

	if (log.lines.length > 0) return { kind: "lines", lines: log.lines.slice(-count) } satisfies LogEvidence;

	if (log.ends === undefined) {
		return {
			kind: "unavailable",
			reason: "its log could not be opened and its state file holds no output",
		} satisfies LogEvidence;
	}

	return (log.earlier ? { kind: "no-line" } : { kind: "empty" }) satisfies LogEvidence;
}

export interface NewOutput {
	lines: number;
	// WARNING: false once a read could not say how many lines arrived (a cut log, a gap wider than the window, the state file's tail): the count is then a lower bound and is not shown.
	exact: boolean;
}

// WARNING: counts the lines that ended after `before` was read, from the byte offsets of `after`, so the count never depends on how much of the log one window holds.
export function outputSince(before: LogSnapshot, after: LogSnapshot) {
	if (before === after) return { lines: 0, exact: true } satisfies NewOutput;

	if (before.kind !== "lines" || after.kind !== "lines") {
		return { lines: 0, exact: after.kind !== "lines" || after.lines.length === 0 } satisfies NewOutput;
	}

	if (before.size === undefined || after.size === undefined || after.ends === undefined || after.from === undefined) {
		const same =
			before.lines.length === after.lines.length && before.lines.every((line, at) => line === after.lines[at]);

		return { lines: 0, exact: same } satisfies NewOutput;
	}

	const since = before.size;
	const lines = after.ends.filter((end) => end > since).length;

	return { lines, exact: after.size >= since && after.from <= since } satisfies NewOutput;
}

// WARNING: a foreground call has no log file: this session's output shows in the chat, a subagent's last 2 KB come from its state file.
const OWN_CALL_OUTPUT = "its output shows in the chat";

export function jobLog(job: ListedJob) {
	if (job.foreground !== undefined) {
		return job.owner.kind === "own"
			? ({ kind: "unavailable", reason: OWN_CALL_OUTPUT } satisfies LogSnapshot)
			: stateTailLines(job.stateTail);
	}

	return job.owner.kind === "own" ? ownLog(job) : childLog(job, job.owner.sessionFile);
}
