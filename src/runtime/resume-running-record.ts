import { resolveSubagentTimeoutState } from "../launch/policy.ts";
import type { ResumeLaunchMetadata } from "../launch/resume.ts";
import type { StoredSubagentLaunchMetadata } from "../session/session-files.ts";
import type { readSubagentTimeoutSidecar } from "../session/timeout-sidecar.ts";
import type { RunningChildWorktree, RunningSubagent } from "../types.ts";

/**
 * The running-child entry of a resumed run: its invocation settings from the
 * persisted metadata, its budgets, and, for a worktree child, the worktree
 * whose claim the run holds until its run end.
 */

function resolveResumeTimeoutPolicy(
	invocationMetadata: StoredSubagentLaunchMetadata | undefined,
	previousTimeout: ReturnType<typeof readSubagentTimeoutSidecar>,
	resumedTimeout: number | undefined,
	resumedIdleTimeout: number | undefined,
) {
	return resolveSubagentTimeoutState({
		timeout: resumedTimeout,
		idleTimeout: resumedIdleTimeout,
		timeoutWarnThreshold: invocationMetadata?.timeoutWarnThreshold,
		onTimeout: invocationMetadata?.onTimeout ?? (previousTimeout?.blocksResume ? "block-resume" : undefined),
	});
}

function resolveResumeParentClosePolicy(
	invocationMetadata: StoredSubagentLaunchMetadata | undefined,
	metadata: ResumeLaunchMetadata,
) {
	return invocationMetadata?.parentClosePolicy ?? metadata.parentClosePolicy ?? "terminate";
}

function resolveResumeAsyncState(
	invocationMetadata: StoredSubagentLaunchMetadata | undefined,
	metadata: ResumeLaunchMetadata,
) {
	const resumedAsync = invocationMetadata?.async ?? metadata.async ?? true;

	return { resumedAsync, blocking: !resumedAsync };
}

export function buildResumedRunningRecord(options: {
	sessionFile: string;
	task: string | undefined;
	name: string;
	resumedAgent: string | undefined;
	metadata: ResumeLaunchMetadata;
	invocationMetadata: StoredSubagentLaunchMetadata | undefined;
	resumedInvocationMetadata: StoredSubagentLaunchMetadata | undefined;
	resumedAutoExit: boolean;
	resumedTimeout: number | undefined;
	resumedIdleTimeout: number | undefined;
	previousTimeout: ReturnType<typeof readSubagentTimeoutSidecar>;
	entryCountBefore: number;
	resumeStartTime: number;
	runtime: { getContextWindow(model: string | undefined): number | undefined };
	worktree: RunningChildWorktree | undefined;
	/** The PI_SUBAGENT_PARENT_INBOX the resumed child gets. */
	parentInbox: string;
	/** The PI_SUBAGENT_TREE_DIR the resumed child gets. */
	treeDirectory: string;
}): RunningSubagent {
	const { invocationMetadata, metadata, runtime } = options;
	const { resumedAsync, blocking } = resolveResumeAsyncState(invocationMetadata, metadata);

	return {
		id: Math.random().toString(16).slice(2, 10),
		name: options.name,
		task: options.task ?? "resumed session",
		agent: options.resumedAgent,
		mode: metadata.mode,
		executionState: "running",
		deliveryState: "detached",
		parentClosePolicy: resolveResumeParentClosePolicy(invocationMetadata, metadata),
		async: resumedAsync,
		blocking,
		autoExit: options.resumedAutoExit,
		reportContextUsage: invocationMetadata?.reportContextUsage ?? true,
		...resolveResumeTimeoutPolicy(
			invocationMetadata,
			options.previousTimeout,
			options.resumedTimeout,
			options.resumedIdleTimeout,
		),
		startTime: options.resumeStartTime,
		sessionFile: options.sessionFile,
		launchEntryCount: options.entryCountBefore,
		modelContextWindow: runtime.getContextWindow(invocationMetadata?.model),
		model: invocationMetadata?.model,
		modelRef: invocationMetadata?.modelRef,
		launchMetadata: options.resumedInvocationMetadata,
		parentInbox: options.parentInbox,
		treeDirectory: options.treeDirectory,
		worktree: options.worktree,
	};
}
