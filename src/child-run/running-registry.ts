import { traceSubagentLaunch } from "../launch/process/trace.ts";
import { releaseSpawnWidthSlot } from "../launch/spawn-width.ts";
import { inboxPathForSession } from "../messaging/inbox.ts";
import { signalChildGroup } from "../process/process-group-stop.ts";
import type { CompletedSubagentResult, RunningSubagent, StartedSubagentToolDetails } from "../types.ts";
import { formatBackgroundHostFallbackNote } from "./background-host-note.ts";
import {
	getSubagentBatchStopMetadata,
	isSubagentBatchBlocking,
	requestSubagentBatchStop,
} from "./coordinator-turn-stop.ts";
import { isAsyncRun } from "./outstanding-work.ts";
import {
	clearSubagentShutdownTimer,
	completedSubagentResults,
	runningSubagents,
	type SubagentToolResult,
} from "./state.ts";

interface RunningSubagentMatch {
	running?: RunningSubagent;
	error?: string;
}

export type TrackedSubagentMatch =
	| { error: string; id?: undefined; cached?: undefined; running?: undefined }
	| { id: string; cached: CompletedSubagentResult; running?: undefined; error?: undefined }
	| { id: string; running: RunningSubagent; cached?: undefined; error?: undefined };

type StartedSubagentDetails = StartedSubagentToolDetails &
	Pick<RunningSubagent, "task" | "agent" | "noSession" | "mode"> & { sessionFile?: string };

function namedLike<T extends { name: string }>(candidates: readonly T[], query: string, anyCase: boolean) {
	return candidates.filter((candidate) =>
		anyCase ? candidate.name.toLowerCase() === query.toLowerCase() : candidate.name === query,
	);
}

export function findRunningSubagent(
	query: string,
	candidates: readonly RunningSubagent[] = [...runningSubagents.values()],
) {
	const byId = candidates.find((agent) => agent.id === query);

	if (byId) return { running: byId } satisfies RunningSubagentMatch;

	for (const anyCase of [false, true]) {
		const [running, ...others] = namedLike(candidates, query, anyCase);

		if (others.length > 0) {
			return { error: `Multiple subagents named "${query}". Use the id instead.` } satisfies RunningSubagentMatch;
		}

		if (running) return { running } satisfies RunningSubagentMatch;
	}

	return { error: `No running subagent matches "${query}".` } satisfies RunningSubagentMatch;
}

function ambiguousMatch(kind: "completed" | "running", query: string) {
	return `Multiple ${kind} subagents match "${query}". Use the id instead.`;
}

export function findTrackedSubagent(query: string) {
	const cachedById = completedSubagentResults.get(query);

	if (cachedById) return { id: cachedById.id, cached: cachedById } satisfies TrackedSubagentMatch;
	const runningById = runningSubagents.get(query);

	if (runningById) return { id: runningById.id, running: runningById } satisfies TrackedSubagentMatch;

	for (const anyCase of [false, true]) {
		const [cached, ...otherCached] = namedLike([...completedSubagentResults.values()], query, anyCase);

		if (otherCached.length > 0) {
			return { error: ambiguousMatch("completed", query) } satisfies TrackedSubagentMatch;
		}

		if (cached) return { id: cached.id, cached } satisfies TrackedSubagentMatch;

		const [running, ...otherRunning] = namedLike([...runningSubagents.values()], query, anyCase);

		if (otherRunning.length > 0) {
			return { error: ambiguousMatch("running", query) } satisfies TrackedSubagentMatch;
		}

		if (running) return { id: running.id, running } satisfies TrackedSubagentMatch;
	}

	return { error: `No subagent matches "${query}".` } satisfies TrackedSubagentMatch;
}

export async function stopRunningSubagentWithDeps(
	running: RunningSubagent,
	closeSurface: (running: RunningSubagent) => Promise<void>,
) {
	clearSubagentShutdownTimer(running);
	running.abortController?.abort();

	signalChildGroup(running, "SIGTERM");

	try {
		await closeSurface(running);
	} catch (error) {
		traceSubagentLaunch("subagent.stop.surface-close-failed", { id: running.id, error: String(error) });
	}

	releaseSpawnWidthSlot(running);
}

export function getChildMessagingRecord(running: Pick<RunningSubagent, "sessionFile" | "parentInbox" | "agent">) {
	return {
		inbox: inboxPathForSession(running.sessionFile),
		parentInbox: running.parentInbox,
		agent: running.agent,
	} satisfies Pick<StartedSubagentToolDetails, "inbox" | "parentInbox" | "agent">;
}

export function getStartedSubagentDetails(running: RunningSubagent) {
	return {
		...getChildMessagingRecord(running),
		id: running.id,
		name: running.name,
		title: running.title,
		task: running.task,
		agent: running.agent,
		sessionFile: running.noSession ? undefined : running.sessionFile,
		noSession: running.noSession,
		status: "started" as const,
		mode: running.mode,
		deliveryState: running.deliveryState,
		parentClosePolicy: running.parentClosePolicy,
		async: isAsyncRun(running),
		autoExit: running.autoExit,
	} satisfies StartedSubagentDetails;
}

function worktreeSentence(running: Pick<RunningSubagent, "worktree">) {
	if (!running.worktree) return "";

	return `It edits its own worktree on branch ${running.worktree.record.branch}; its work reaches your checkout when you integrate the handoff in its result.`;
}

export function formatResumedSubagentText(
	running: Pick<RunningSubagent, "name" | "worktree" | "backgroundHostFallback" | "startWarning">,
) {
	const sentence = worktreeSentence(running);
	const startWarning = running.startWarning ? `\n\nWarning: ${running.startWarning}` : "";

	return `Session "${running.name}" resumed. Its report arrives later as a steer message: do not poll, and do not assume its results before it appears.${sentence ? ` ${sentence}` : ""}${formatBackgroundHostFallbackNote(running)}${startWarning}`;
}

function getStartedSubagentResult(running: RunningSubagent) {
	const isAsync = isAsyncRun(running);
	const sentence = worktreeSentence(running);

	return {
		content: [
			{
				type: "text" as const,
				text:
					`Sub-agent "${running.name}" launched ${isAsync ? "async" : "sync"} with id ${running.id}. ` +
					(sentence ? `${sentence} ` : "") +
					(isAsync
						? `Results will be delivered automatically as a steer message when it finishes. `
						: `The parent is waiting for this result before continuing. `) +
					`Use this exact id to stop or message this child.`,
			},
		],
		details: getStartedSubagentDetails(running),
		...getSubagentBatchStopMetadata(),
	} satisfies SubagentToolResult;
}

export async function launchedSubagentResult(
	running: RunningSubagent,
	waitForResult: (id: string) => Promise<SubagentToolResult>,
) {
	if (shouldAwaitSubagentLaunch(running)) return waitForResult(running.id);

	if (isAsyncRun(running)) requestSubagentBatchStop();

	return getStartedSubagentResult(running);
}

export function shouldAwaitSubagentLaunch(running: Pick<RunningSubagent, "blocking">) {
	return (running.blocking ?? false) || isSubagentBatchBlocking();
}
