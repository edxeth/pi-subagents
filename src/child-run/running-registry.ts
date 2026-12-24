import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { inboxPathForSession } from "../messaging/inbox.ts";
import type { CompletedSubagentResult, RunningSubagent, StartedSubagentToolDetails, SubagentResult } from "../types.ts";
import type { SubagentToolResult } from "./state.ts";
import type { TrackedSubagentMatch } from "./wait.ts";
import { formatBackgroundHostFallbackNote } from "./background-host-note.ts";
import { deliverCompletedSubagentResult, routeSubagentOutcome } from "./result-router.ts";
import {
	clearSubagentShutdownTimer,
	completedSubagentResults,
	getSubagentBatchStopMetadata,
	isSubagentBatchBlocking,
	requestSubagentBatchStop,
	runningSubagents,
} from "./state.ts";
import { releaseSpawnWidthSlot } from "../launch/spawn-width.ts";

export interface RunningRegistryRuntime {
	formatElapsed(elapsed: number): string;
	updateWidget(): void;
	waitForSubagentResult(params: { id: string }, signal?: AbortSignal): Promise<SubagentToolResult>;
}

interface RunningSubagentMatch {
	running?: RunningSubagent;
	error?: string;
}

type StartedSubagentDetails = StartedSubagentToolDetails &
	Pick<RunningSubagent, "task" | "agent" | "noSession" | "mode"> & { sessionFile?: string };

export function findRunningSubagent(
	query: string,
	candidates: readonly RunningSubagent[] = [...runningSubagents.values()],
) {
	const byId = candidates.find((agent) => agent.id === query);

	if (byId) return { running: byId } satisfies RunningSubagentMatch;

	const exactNameMatches = candidates.filter((agent) => agent.name === query);

	if (exactNameMatches.length === 1) return { running: exactNameMatches[0] } satisfies RunningSubagentMatch;

	if (exactNameMatches.length > 1) {
		return {
			error: `Multiple subagents named "${query}". Use the id instead.`,
		} satisfies RunningSubagentMatch;
	}

	const normalizedQuery = query.toLowerCase();
	const ciMatches = candidates.filter((agent) => agent.name.toLowerCase() === normalizedQuery);

	if (ciMatches.length === 1) return { running: ciMatches[0] } satisfies RunningSubagentMatch;

	if (ciMatches.length > 1) {
		return {
			error: `Multiple subagents named "${query}". Use the id instead.`,
		} satisfies RunningSubagentMatch;
	}

	return { error: `No running subagent matches "${query}".` } satisfies RunningSubagentMatch;
}

export function findTrackedSubagent(query: string) {
	const cachedById = completedSubagentResults.get(query);

	if (cachedById) return { id: cachedById.id, cached: cachedById } satisfies TrackedSubagentMatch;
	const runningById = runningSubagents.get(query);

	if (runningById) return { id: runningById.id, running: runningById } satisfies TrackedSubagentMatch;

	const exactCachedMatches = [...completedSubagentResults.values()].filter((agent) => agent.name === query);

	if (exactCachedMatches.length === 1) {
		return { id: exactCachedMatches[0].id, cached: exactCachedMatches[0] } satisfies TrackedSubagentMatch;
	}

	if (exactCachedMatches.length > 1) {
		return {
			error: `Multiple completed subagents match "${query}". Use the id instead.`,
		} satisfies TrackedSubagentMatch;
	}

	const exactRunningMatches = [...runningSubagents.values()].filter((agent) => agent.name === query);

	if (exactRunningMatches.length === 1) {
		return { id: exactRunningMatches[0].id, running: exactRunningMatches[0] } satisfies TrackedSubagentMatch;
	}

	if (exactRunningMatches.length > 1) {
		return {
			error: `Multiple running subagents match "${query}". Use the id instead.`,
		} satisfies TrackedSubagentMatch;
	}

	const normalizedQuery = query.toLowerCase();

	const ciCachedMatches = [...completedSubagentResults.values()].filter(
		(agent) => agent.name.toLowerCase() === normalizedQuery,
	);

	if (ciCachedMatches.length === 1) {
		return { id: ciCachedMatches[0].id, cached: ciCachedMatches[0] } satisfies TrackedSubagentMatch;
	}

	if (ciCachedMatches.length > 1) {
		return {
			error: `Multiple completed subagents match "${query}". Use the id instead.`,
		} satisfies TrackedSubagentMatch;
	}

	const ciRunningMatches = [...runningSubagents.values()].filter(
		(agent) => agent.name.toLowerCase() === normalizedQuery,
	);

	if (ciRunningMatches.length === 1) {
		return { id: ciRunningMatches[0].id, running: ciRunningMatches[0] } satisfies TrackedSubagentMatch;
	}

	if (ciRunningMatches.length > 1) {
		return {
			error: `Multiple running subagents match "${query}". Use the id instead.`,
		} satisfies TrackedSubagentMatch;
	}

	return { error: `No subagent matches "${query}".` } satisfies TrackedSubagentMatch;
}

export async function stopRunningSubagentWithDeps(
	running: RunningSubagent,
	closeSurface: (running: RunningSubagent) => Promise<void>,
) {
	clearSubagentShutdownTimer(running);
	running.abortController?.abort();

	if (running.childProcess?.pid) {
		try {
			process.kill(-running.childProcess.pid, "SIGTERM");
		} catch {
			running.childProcess.kill("SIGTERM");
		}
	}

	try {
		await closeSurface(running);
	} catch {}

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
		async: running.async !== false,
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
	const isAsync = running.async ?? !(running.blocking ?? false);
	const sentence = worktreeSentence(running);

	if (isAsync) requestSubagentBatchStop();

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

export async function getLaunchedSubagentResultWithDeps(
	running: RunningSubagent,
	runtime: RunningRegistryRuntime,
	signal?: AbortSignal,
) {
	const parentShouldWait = shouldAwaitSubagentLaunch(running);

	if (!parentShouldWait) return getStartedSubagentResult(running);

	return runtime.waitForSubagentResult({ id: running.id }, signal);
}

export function shouldAwaitSubagentLaunch(running: Pick<RunningSubagent, "blocking" | "async">) {
	return (running.blocking ?? false) || isSubagentBatchBlocking();
}

export function deliverCompletedSubagentResultViaSteer(
	pi: Pick<ExtensionAPI, "sendMessage">,
	cached: CompletedSubagentResult,
	formatElapsed: (elapsed: number) => string,
) {
	return deliverCompletedSubagentResult(pi, cached, formatElapsed);
}

export function routeDetachedSubagentCompletion(
	pi: Pick<ExtensionAPI, "sendMessage">,
	running: RunningSubagent,
	result: SubagentResult,
	formatElapsed: (elapsed: number) => string,
	updateWidget: () => void,
) {
	const routed = routeSubagentOutcome({
		pi,
		running,
		result,
		formatElapsed,
		updateWidget,
	});

	if (routed.kind !== "completion") {
		throw new Error("routeDetachedSubagentCompletion received a child ping result");
	}

	return routed.completed;
}

function handleDetachedSubagentOutcome(
	pi: Pick<ExtensionAPI, "sendMessage">,
	running: RunningSubagent,
	result: SubagentResult,
	formatElapsed: (elapsed: number) => string,
	updateWidget: () => void,
) {
	routeSubagentOutcome({
		pi,
		running,
		result,
		formatElapsed,
		updateWidget,
	});
}

export function wireSubagentSteerBackWithDeps(
	pi: Pick<ExtensionAPI, "sendMessage">,
	running: RunningSubagent,
	watchPromise: Promise<SubagentResult>,
	formatElapsed: (elapsed: number) => string,
	updateWidget: () => void,
) {
	watchPromise
		.then((result) => handleDetachedSubagentOutcome(pi, running, result, formatElapsed, updateWidget))
		.catch((err) => {
			const message = err instanceof Error ? err.message : undefined;

			releaseSpawnWidthSlot(running);
			runningSubagents.delete(running.id);
			updateWidget();
			pi.sendMessage(
				{
					customType: "subagent_result",
					content: `Sub-agent "${running.name}" error: ${message ?? String(err)}`,
					display: true,
					details: {
						id: running.id,
						name: running.name,
						task: running.task,
						deliveryState: running.deliveryState,
						parentClosePolicy: running.parentClosePolicy,
						error: message,
					},
				},
				{ triggerTurn: true, deliverAs: "steer" },
			);
		});
}
