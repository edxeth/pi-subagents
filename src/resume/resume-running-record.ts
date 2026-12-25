import type { SurfaceOwner } from "../mux/herdr-core-placement.ts";
import type { RunningChildWorktree } from "../worktree/lifecycle/worktree-record-writes.ts";
import { launchAddresses } from "../launch-contract/child-launch-env.ts";
import {
	resolveSubagentIdleAlert,
	resolveSubagentParentClosePolicy,
	resolveSubagentReportContextUsage,
	resolveSubagentTimeoutState,
} from "../launch/policy.ts";
import { newRunId } from "../launch/process/running-record.ts";
import type { ResumeEnvPlan } from "./resume-env.ts";
import type { ResumeLaunchMetadata } from "../session/session-resume.ts";
import type { StoredSubagentLaunchMetadata } from "../session/session-files.ts";
import type { SubagentTimeoutVerdict } from "../child-run/timeout/timeout-sidecar.ts";
import type { RunningSubagent } from "../types.ts";

export function buildResumedRunningRecord(options: {
	sessionFile: string;
	task: string | undefined;
	name: string;
	agent: string | undefined;
	metadata: ResumeLaunchMetadata;
	invocationMetadata: StoredSubagentLaunchMetadata | undefined;
	autoExit: boolean;
	previousTimeout: SubagentTimeoutVerdict | null;
	entryCountBefore: number;
	envPlan: ResumeEnvPlan;
	modelContextWindow: number | undefined;
	worktree: RunningChildWorktree | undefined;
	surfaceOwner: SurfaceOwner | undefined;
}) {
	const { invocationMetadata, metadata, envPlan } = options;
	const async = invocationMetadata?.async ?? metadata.async ?? true;

	const running: RunningSubagent = {
		id: newRunId(),
		name: options.name,
		task: options.task ?? "resumed session",
		agent: options.agent,
		mode: metadata.mode,
		executionState: "running",
		deliveryState: "detached",
		parentClosePolicy: resolveSubagentParentClosePolicy({
			parentClosePolicy: invocationMetadata?.parentClosePolicy ?? metadata.parentClosePolicy,
		}),
		async,
		blocking: !async,
		autoExit: options.autoExit,
		reportContextUsage: resolveSubagentReportContextUsage(invocationMetadata ?? null),
		...resolveSubagentTimeoutState({
			timeout: envPlan.resumedTimeout,
			idleTimeout: envPlan.resumedIdleTimeout,
			timeoutWarnThreshold: invocationMetadata?.timeoutWarnThreshold,
			onTimeout: invocationMetadata?.onTimeout ?? (options.previousTimeout?.blocksResume ? "block-resume" : undefined),
		}),
		...resolveSubagentIdleAlert(invocationMetadata?.idleAlert),
		startTime: envPlan.resumeStartTime,
		sessionFile: options.sessionFile,
		launchEntryCount: options.entryCountBefore,
		modelContextWindow: options.modelContextWindow,
		model: invocationMetadata?.model,
		modelRef: invocationMetadata?.modelRef,
		launchMetadata: invocationMetadata,
		...launchAddresses(envPlan.envVars),
		worktree: options.worktree,
		surfaceOwner: options.surfaceOwner,
	};

	return running;
}
