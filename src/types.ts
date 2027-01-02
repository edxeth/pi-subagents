import type { Readable, Writable } from "node:stream";
import type { ExpiredTimeoutBudget } from "./child-run/timeout/timeout-budget.ts";
import type { ModelUsage } from "./session/run-usage.ts";
import type { StoredSubagentLaunchMetadata } from "./session/session-files.ts";
import type { SurfaceOwner } from "./mux/herdr-core-placement.ts";
import type { HerdrPlacementPolicy } from "./mux/herdr-placement-policy.ts";
import type { WorktreeRunEndReport } from "./worktree/lifecycle/worktree-handback.ts";
import type { WorktreeFallback } from "./worktree/lifecycle/worktree-launch.ts";
import type { RunningChildWorktree } from "./worktree/lifecycle/worktree-record-writes.ts";

export type DeliveryState = "detached" | "awaited";

export interface BackgroundChildProcess extends NodeJS.EventEmitter {
	readonly pid?: number | undefined;
	readonly exitCode: number | null;
	readonly signalCode: NodeJS.Signals | null;
	readonly spawnargs: string[];
	readonly stdin: Writable | null;
	readonly stdout: Readable | null;
	readonly stderr: Readable | null;
	kill(signal?: NodeJS.Signals): boolean;
	ref(): void;
	unref(): void;
}

export type ParentClosePolicy = "terminate" | "continue";

type CompletedDelivery = "steer" | "wait";

export type SubagentCompletionStatus = "completed" | "failed" | "cancelled";

export type SubagentSummarySource = "subagent" | "runtime" | "watcher-reaped";

export type SubagentTimeoutKind = "timeout" | "idle-timeout";

export interface SubagentTimeoutBudget {
	timeoutSeconds?: number;
	idleTimeoutSeconds?: number;
}

export interface SubagentParamsInput {
	name: string;
	task: string;
	title: string;
	agent: string;
	systemPrompt?: string;
	model?: string;
	thinking?: string;
	skills?: string;
	injectSkills?: string;
	tools?: string;
	cwd?: string;
	background?: boolean;
	async?: boolean;
	blocking?: boolean;
	forcedCwd?: string;
	launchEnv?: Record<string, string>;
	sessionFile?: string;
}

interface SubagentPing {
	name: string;
	message: string;
}

export interface OperatorStop {
	by: "operator";
	note?: string;
	wake: boolean;
}

export interface SubagentResult {
	name: string;
	task: string;
	summary: string;
	deliveryId?: string;
	summarySource?: SubagentSummarySource;
	stoppedBeforeResult?: true;
	sessionFile?: string;
	exitCode: number;
	elapsed: number;
	outputTokens?: number;
	contextTokens?: number;
	contextWindow?: number;
	contextWarned?: boolean;
	contextExhausted?: boolean;
	timedOut?: SubagentTimeoutKind;
	timedOutAfter?: number;
	timedOutDuring?: string;
	timeoutBlocksResume?: boolean;
	timeoutKillFailed?: boolean;
	endedInReportPhase?: { seconds: number };
	error?: string;
	verifiedRunCancelled?: true;
	errorMessage?: string;
	ping?: SubagentPing;
	worktreeRunEnd?: WorktreeRunEndReport;
	backgroundHostFallback?: string;
}

export interface CompletedSubagentResult extends SubagentResult {
	id: string;
	agent?: string;
	mode: "interactive" | "background";
	status: SubagentCompletionStatus;
	deliveryState: DeliveryState;
	parentClosePolicy: ParentClosePolicy;
	async: boolean;
	autoExit?: boolean;
	noSession?: boolean;
	reportContextUsage?: boolean;
	operatorStop?: OperatorStop;
	deliveredTo: CompletedDelivery | null;
}

export interface RunningSubagent {
	terminalSummaryReaped?: boolean;
	id: string;
	name: string;
	task: string;
	title?: string;
	agent?: string;
	mode: "interactive" | "background";
	executionState: "starting" | "running";
	deliveryState: DeliveryState;
	parentClosePolicy: ParentClosePolicy;
	blocking?: boolean;
	async?: boolean;
	autoExit?: boolean;
	noSession?: boolean;
	reportContextUsage?: boolean;
	timeoutBudget?: SubagentTimeoutBudget;
	idleAlertSeconds?: number;
	timeoutBlocksResume?: boolean;
	reportPhaseOpen?: boolean;
	lastProgressAt?: number;
	signOfLifeMissingSince?: number;
	signOfLifeOverdueMs?: number;
	progressStamp?: string;
	timeoutExpiry?: ExpiredTimeoutBudget;
	timeoutKillFailed?: boolean;
	resultOwner?: { kind: CompletedDelivery; ownerId: string };
	completionPromise?: Promise<SubagentResult>;
	surface?: string;
	surfaceOwner?: SurfaceOwner;
	herdrPlacementPolicy?: HerdrPlacementPolicy;
	childProcess?: BackgroundChildProcess;
	hostedTerminal?: string;
	backgroundHostFallback?: string;
	startWarning?: string;
	stderrTail?: string;
	stdoutTail?: string;
	startTime: number;
	sessionFile: string;
	launchEntryCount?: number;
	runUsage?: ModelUsage[];
	runUsageFiles?: string[];
	messageCount?: number;
	toolUses?: number;
	totalTokens?: number;
	contextTokens?: number;
	modelContextWindow?: number;
	model?: string;
	modelRef?: string;
	launchMetadata?: StoredSubagentLaunchMetadata;
	parentInbox?: string;
	treeDirectory?: string;
	contextLabel?: string;
	activity?: string;
	activityStartedAt?: number;
	taskPreview?: string;
	abortController?: AbortController;
	operatorStop?: OperatorStop;
	// WARNING: unset on a child an earlier build launched and /reload kept: its report goes out through that build's code, which knows neither note nor wake choice.
	honorsOperatorStop?: true;
	detachWatch?: () => void;
	allowSteerDelivery?: boolean;
	shutdownTimer?: ReturnType<typeof setTimeout>;
	doneSentinelFile?: string;
	verifiedRunDir?: string;
	verifiedRunId?: string;
	verifiedRunCancelDenied?: boolean;
	requestVerifiedRunCancel?: (operatorStop?: OperatorStop) => void;
	worktree?: RunningChildWorktree;
	worktreeFallback?: WorktreeFallback;
	stopUnprovenReason?: string;
}

export type WatchedSubagent = RunningSubagent & { completionPromise: Promise<SubagentResult> };
