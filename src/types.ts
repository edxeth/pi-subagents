import type { Readable, Writable } from "node:stream";
import type { Color } from "@earendil-works/pi-tui";
import type { ModelUsage } from "./session/run-usage.ts";
import type { StoredSubagentLaunchMetadata } from "./session/session-files.ts";
import type { Claim, WorktreeRecord } from "./worktree/record.ts";
import type { HerdrPlacementPolicy } from "./mux/herdr-placement-policy.ts";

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

export interface SurfaceOwner {
	sessionId: string;
	title: string | undefined;
}

type CompletedDelivery = "steer" | "wait";

export type SubagentCompletionStatus = "completed" | "failed" | "cancelled";

export type SubagentSummarySource = "subagent" | "runtime" | "watcher-reaped";

export type ParentShutdownAction = "terminate" | "continue";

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

export interface WaitParams {
	id: string;
	timeout?: number;
	onTimeout?: "error" | "return_pending" | "detach" | "return";
}

interface SubagentPing {
	name: string;
	message: string;
}

export interface SubagentResult {
	name: string;
	task: string;
	summary: string;
	deliveryId?: string;
	summarySource?: SubagentSummarySource;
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
	timeoutBlocksResume?: boolean;
	timeoutKillFailed?: boolean;
	timeoutWrapUp?: { kind: SubagentTimeoutKind; seconds: number; threshold: number };
	error?: string;
	errorMessage?: string;
	ping?: SubagentPing;
	worktreeRunEnd?: WorktreeRunEndReport;
	backgroundHostFallback?: string;
}

export interface WorktreeRunEndReport {
	note: string;
	changesDelivery?: { sessionFile: string; lastCaptureCommit: string | null };
}

export interface CompletedSubagentResult extends SubagentResult {
	id: string;
	agent?: string;
	mode: "interactive" | "background";
	status: SubagentCompletionStatus;
	deliveryState: DeliveryState;
	parentClosePolicy: ParentClosePolicy;
	// WARNING: deprecated alias; readers treat blocking: true as async: false, so prefer async.
	blocking?: boolean;
	async: boolean;
	autoExit?: boolean;
	noSession?: boolean;
	reportContextUsage?: boolean;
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
	timeoutWarnThreshold?: number;
	timeoutWrapUp?: { kind: SubagentTimeoutKind; seconds: number; threshold: number };
	timeoutWrapUpMode?: boolean;
	timeoutWrapUpDeadlineAt?: number;
	lastProgressAt?: number;
	progressStamp?: string;
	timeoutExpiry?: { kind: SubagentTimeoutKind; seconds: number };
	timeoutKillTimer?: ReturnType<typeof setTimeout>;
	timeoutKillFailed?: boolean;
	resultOwner?: { kind: CompletedDelivery; ownerId: string };
	completionPromise?: Promise<SubagentResult>;
	spawnWidthSlotAcquired?: boolean;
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
	lastAssistantText?: string;
	pendingToolCount?: number;
	abortController?: AbortController;
	detachWatch?: () => void;
	allowSteerDelivery?: boolean;
	shutdownTimer?: ReturnType<typeof setTimeout>;
	doneSentinelFile?: string;
	verifiedRunDir?: string;
	verifiedRunId?: string;
	verifiedRunCancelDenied?: boolean;
	surfaceClosePromise?: Promise<void>;
	worktree?: RunningChildWorktree;
	worktreeFallback?: WorktreeFallback;
	stopUnprovenReason?: string;
}

export interface WorktreeFallback {
	folder: string;
	reason: string;
}

export interface RunningChildWorktree {
	claim: Claim;
	record: WorktreeRecord;
	recordsFolder: string;
	commonDir: string;
	writeRecord?: (folder: string, record: WorktreeRecord) => Promise<void>;
}

export interface StartedSubagentToolDetails {
	inbox?: string;
	parentInbox?: string;
	agent?: string;
	id?: string;
	name?: string;
	title?: string;
	status?: string;
	error?: string;
	deliveryState?: string;
	parentClosePolicy?: string;
	async?: boolean;
	autoExit?: boolean;
}

export interface SessionUsage {
	totalTokens?: number;
	input?: number;
	output?: number;
	cacheRead?: number;
	cacheWrite?: number;
}

export interface SessionContentBlock {
	type?: string;
	id?: string;
	name?: string;
	text?: string;
}

export interface SessionMessageLike {
	role?: string;
	content?: SessionContentBlock[];
	usage?: SessionUsage;
	stopReason?: string;
	errorMessage?: string;
	toolCallId?: string;
	provider?: string;
	model?: string;
}

export interface SessionEntryLike {
	type?: string;
	timestamp?: unknown;
	message?: SessionMessageLike;
}

export interface SubagentResultMessageDetails {
	name?: string;
	agent?: string;
	exitCode?: number;
	elapsed?: number;
	sessionFile?: string;
	outputTokens?: number;
	contextTokens?: number;
	contextWindow?: number;
	timedOut?: SubagentTimeoutKind;
	timedOutAfter?: number;
	timeoutBlocksResume?: boolean;
	timeoutKillFailed?: boolean;
	timeoutWrapUp?: { kind: SubagentTimeoutKind; seconds: number; threshold: number };
	error?: string;
	errorMessage?: string;
}

export interface SubagentPingMessageDetails {
	id?: string;
	name?: string;
	task?: string;
	agent?: string;
	mode?: "interactive" | "background";
	deliveryState?: DeliveryState;
	parentClosePolicy?: ParentClosePolicy;
	blocking?: boolean;
	async?: boolean;
	elapsed?: number;
	sessionFile?: string;
	outputTokens?: number;
	message?: string;
	timeoutKillFailed?: boolean;
}

// WARNING: Pi's Theme has every member; a theme without colors and style (a test double) draws with its fg tokens alone, as an indexed theme does (panel-palette.ts).
export interface WidgetThemeLike {
	fg(tone: string, text: string): string;
	bold(text: string): string;
	readonly appearance?: "dark" | "light";
	readonly colors?: Readonly<Record<string, Color | undefined>>;
	style?(text: string, options: { fg?: Color | string; bg?: Color | string; bold?: boolean }): string;
}

export interface WidgetTuiLike {
	terminal?: {
		columns?: number;
	};
}
