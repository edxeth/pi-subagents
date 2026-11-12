import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { inboxPathForSession } from "../session/inbox.ts";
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
import { releaseSpawnWidthSlot } from "./spawn-width.ts";

export interface RunningRegistryRuntime {
	formatElapsed(elapsed: number): string;
	updateWidget(): void;
	waitForSubagentResult(params: { id: string }, signal?: AbortSignal): Promise<SubagentToolResult>;
}

/** Outcome of a lookup among running children only. */
export interface RunningSubagentMatch {
	running?: RunningSubagent;
	error?: string;
}

/** What a launch reports back about the child it started. */
export type StartedSubagentDetails = StartedSubagentToolDetails &
	Pick<RunningSubagent, "task" | "agent" | "noSession" | "mode"> & { sessionFile?: string };

/** A running child by id, then exact name, then case-insensitive name, among `candidates` (default: every running entry). */
export function findRunningSubagent(
	query: string,
	candidates: readonly RunningSubagent[] = [...runningSubagents.values()],
): RunningSubagentMatch {
	const byId = candidates.find((agent) => agent.id === query);

	if (byId) return { running: byId };

	const exactNameMatches = candidates.filter((agent) => agent.name === query);

	if (exactNameMatches.length === 1) return { running: exactNameMatches[0] };

	if (exactNameMatches.length > 1) {
		return {
			error: `Multiple subagents named "${query}". Use the id instead.`,
		};
	}

	const normalizedQuery = query.toLowerCase();
	const ciMatches = candidates.filter((agent) => agent.name.toLowerCase() === normalizedQuery);

	if (ciMatches.length === 1) return { running: ciMatches[0] };

	if (ciMatches.length > 1) {
		return {
			error: `Multiple subagents named "${query}". Use the id instead.`,
		};
	}

	return { error: `No running subagent matches "${query}".` };
}

export function findTrackedSubagent(query: string): TrackedSubagentMatch {
	const cachedById = completedSubagentResults.get(query);

	if (cachedById) return { id: cachedById.id, cached: cachedById };
	const runningById = runningSubagents.get(query);

	if (runningById) return { id: runningById.id, running: runningById };

	const exactCachedMatches = [...completedSubagentResults.values()].filter((agent) => agent.name === query);

	if (exactCachedMatches.length === 1) {
		return { id: exactCachedMatches[0].id, cached: exactCachedMatches[0] };
	}

	if (exactCachedMatches.length > 1) {
		return {
			error: `Multiple completed subagents match "${query}". Use the id instead.`,
		};
	}

	const exactRunningMatches = [...runningSubagents.values()].filter((agent) => agent.name === query);

	if (exactRunningMatches.length === 1) {
		return { id: exactRunningMatches[0].id, running: exactRunningMatches[0] };
	}

	if (exactRunningMatches.length > 1) {
		return {
			error: `Multiple running subagents match "${query}". Use the id instead.`,
		};
	}

	const normalizedQuery = query.toLowerCase();

	const ciCachedMatches = [...completedSubagentResults.values()].filter(
		(agent) => agent.name.toLowerCase() === normalizedQuery,
	);

	if (ciCachedMatches.length === 1) {
		return { id: ciCachedMatches[0].id, cached: ciCachedMatches[0] };
	}

	if (ciCachedMatches.length > 1) {
		return {
			error: `Multiple completed subagents match "${query}". Use the id instead.`,
		};
	}

	const ciRunningMatches = [...runningSubagents.values()].filter(
		(agent) => agent.name.toLowerCase() === normalizedQuery,
	);

	if (ciRunningMatches.length === 1) {
		return { id: ciRunningMatches[0].id, running: ciRunningMatches[0] };
	}

	if (ciRunningMatches.length > 1) {
		return {
			error: `Multiple running subagents match "${query}". Use the id instead.`,
		};
	}

	return { error: `No subagent matches "${query}".` };
}

export async function stopRunningSubagentWithDeps(
	running: RunningSubagent,
	closeSurface: (running: RunningSubagent) => Promise<void>,
): Promise<void> {
	clearSubagentShutdownTimer(running);
	running.abortController?.abort();

	// Always kill the child process/surface regardless of abortController.
	// abortController only stops the watcher polling loop; the child would
	// otherwise keep running and deliver stale results via steer.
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

/** The messaging facts a launch or resume records for the session that started the child (ADR 0006). */
export function getChildMessagingRecord(
	running: Pick<RunningSubagent, "sessionFile" | "parentInbox" | "agent">,
): Pick<StartedSubagentToolDetails, "inbox" | "parentInbox" | "agent"> {
	// A no-session child's inbox sits beside the session path its launch named, like any other child's.
	return { inbox: inboxPathForSession(running.sessionFile), parentInbox: running.parentInbox, agent: running.agent };
}

export function getStartedSubagentDetails(running: RunningSubagent): StartedSubagentDetails {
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
	};
}

/** The sentence that tells the parent a started child edits its own worktree; empty for a child without one. */
function worktreeSentence(running: Pick<RunningSubagent, "worktree">): string {
	if (!running.worktree) return "";

	return `It edits its own worktree on branch ${running.worktree.record.branch}; your files change only when you integrate the handoff in its result.`;
}

/** The text of an async `subagent_resume` result. */
export function formatResumedSubagentText(
	running: Pick<RunningSubagent, "name" | "worktree" | "backgroundHostFallback">,
): string {
	const sentence = worktreeSentence(running);

	return `Session "${running.name}" resumed.${sentence ? ` ${sentence}` : ""}${formatBackgroundHostFallbackNote(running)}`;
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
					`Use this exact id if you need to resume or stop this child.`,
			},
		],
		details: getStartedSubagentDetails(running),
		...getSubagentBatchStopMetadata(),
	};
}

export async function getLaunchedSubagentResultWithDeps(
	running: RunningSubagent,
	runtime: RunningRegistryRuntime,
	signal?: AbortSignal,
) {
	const parentShouldWait = shouldAwaitSubagentLaunch(running);

	if (!parentShouldWait) return getStartedSubagentResult(running);

	// The parent waited, so the report is already in this tool result. The
	// coordinator-only turn stop exists for detached launches only; a stop mark
	// here would end the turn before the model reads the report.
	return runtime.waitForSubagentResult({ id: running.id }, signal);
}

/**
 * Whether the parent should await this subagent launch synchronously instead
 * of returning a started result. True when the agent is blocking
 * (`async: false` in frontmatter) OR when the current tool batch contains
 * another blocking subagent launch or resume. Ordinary sibling tools do not
 * create a wait barrier.
 *
 * Shared between the subagent and subagent_resume tools so both paths agree
 * on the await decision and inherit the same mixed-batch sync semantics.
 */
export function shouldAwaitSubagentLaunch(running: Pick<RunningSubagent, "blocking" | "async">): boolean {
	return (running.blocking ?? false) || isSubagentBatchBlocking();
}

export function deliverCompletedSubagentResultViaSteer(
	pi: Pick<ExtensionAPI, "sendMessage">,
	cached: CompletedSubagentResult,
	formatElapsed: (elapsed: number) => string,
): CompletedSubagentResult {
	return deliverCompletedSubagentResult(pi, cached, formatElapsed);
}

export function routeDetachedSubagentCompletion(
	pi: Pick<ExtensionAPI, "sendMessage">,
	running: RunningSubagent,
	result: SubagentResult,
	formatElapsed: (elapsed: number) => string,
	updateWidget: () => void,
): CompletedSubagentResult {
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
): void {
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
): void {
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
