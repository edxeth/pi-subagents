import type { Readable, Writable } from "node:stream";
import type { StoredSubagentLaunchMetadata } from "./session/session-files.ts";
import type { Claim, WorktreeRecord } from "./worktree/record.ts";

export type DeliveryState = "detached" | "awaited";

/**
 * What the runtime uses of a background child's process: a spawned `ChildProcess`, or the program of the herdr-core
 * terminal that hosts the child. `pid` leads the child's process group, which the runtime signals and probes.
 */
export interface BackgroundChildProcess extends NodeJS.EventEmitter {
	readonly pid?: number | undefined;
	/** Null until the child exits, and after an exit by signal. */
	readonly exitCode: number | null;
	/** The signal that ended the child, once it ended by one. */
	readonly signalCode: NodeJS.Signals | null;
	/** The program and arguments that started the process. */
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

export type ParentShutdownAction = "terminate" | "continue";

/** Which runtime budget a killed child exceeded. */
export type SubagentTimeoutKind = "timeout" | "idle-timeout";

/**
 * Wall-clock and idle budgets for one child. An omitted budget is unbounded,
 * which is the default for every agent.
 */
export interface SubagentTimeoutBudget {
	/** Seconds of total runtime since launch. */
	timeoutSeconds?: number;
	/** Seconds without the child's session file growing. */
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
	/**
	 * Internal, runtime-only launch override: force the child process cwd
	 * (verified fan-out points each candidate at its own git worktree).
	 * Privileged — the model-callable subagent tool strips it at the boundary
	 * and its schema never advertises it.
	 */
	forcedCwd?: string;
	/**
	 * Internal, runtime-only per-candidate env applied on top of the frozen
	 * launch blueprint (e.g. COMPOSE_PROJECT_NAME/PORT_OFFSET per worktree).
	 * Wins over static frontmatter `env` on collision (warned). Stripped from
	 * model-callable tool input like `forcedCwd`.
	 */
	launchEnv?: Record<string, string>;
	/**
	 * Internal, runtime-only launch override: the child session file, chosen
	 * before planning (a verified fan-out attempt derives its child id and
	 * worktree from this name). Stripped from model-callable tool input like
	 * `forcedCwd`.
	 */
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
	/** Verified fan-out delivery handshake id (`<runId>-g<generation>`); present
	 * when this result carries a lease that must end in a delivery receipt. */
	deliveryId?: string;
	/** Origin of the summary text. Omitted legacy results are treated as subagent output. */
	summarySource?: SubagentSummarySource;
	sessionFile?: string;
	exitCode: number;
	elapsed: number;
	outputTokens?: number;
	/** Context tokens used by the child when it finished. */
	contextTokens?: number;
	/** Context-window size for the child's final usage snapshot. */
	contextWindow?: number;
	/** True when the child's exit was owned by its context-warning policy. */
	contextWarned?: boolean;
	/** True when the child failed while its context was already spent. */
	contextExhausted?: boolean;
	/** Set when the runtime killed the child for exceeding a timeout budget. */
	timedOut?: SubagentTimeoutKind;
	/** The budget, in seconds, that expired. */
	timedOutAfter?: number;
	/** True when the agent's `on-timeout` policy refuses a resume of this session. */
	timeoutBlocksResume?: boolean;
	/** True when the runtime could not confirm the child was terminated. */
	timeoutKillFailed?: boolean;
	/** The soft deadline that interrupted work and started a report-only continuation. */
	timeoutWrapUp?: { kind: SubagentTimeoutKind; seconds: number; threshold: number };
	error?: string;
	errorMessage?: string;
	ping?: SubagentPing;
	/** What the end of a worktree child's run tells the parent; rendered after the report in every outcome. */
	worktreeRunEnd?: WorktreeRunEndReport;
	/** Why the last run of a background child ran as a plain process instead of in a herdr-core terminal. */
	backgroundHostFallback?: string;
}

/**
 * The end of a worktree child's run as the parent reads it:
 * the handoff block, or why the folder was kept. It stays apart from
 * `summary`, so it reaches the parent also when the child produced no report,
 * and `summary` stays the child's or the runtime's own text.
 */
export interface WorktreeRunEndReport {
	note: string;
	/**
	 * Set when the note hands back changes: the worktree sidecar of this session
	 * records the delivery once a steer, a wait, or a join gave the note to the
	 * parent, and the last capture commit to keep when the sidecar
	 * is missing.
	 */
	changesDelivery?: { sessionFile: string; lastCaptureCommit: string | null };
}

export interface CompletedSubagentResult extends SubagentResult {
	id: string;
	agent?: string;
	mode: "interactive" | "background";
	status: SubagentCompletionStatus;
	deliveryState: DeliveryState;
	parentClosePolicy: ParentClosePolicy;
	/** @deprecated compat — stop writing. Readers treat blocking: true as async: false. */
	blocking?: boolean;
	async: boolean;
	autoExit?: boolean;
	/** True for a `no-session` child: it kept no session file, so it cannot be resumed. */
	noSession?: boolean;
	reportContextUsage?: boolean;
	deliveredTo: CompletedDelivery | null;
}

export interface RunningSubagent {
	/** The terminal-summary watcher requested SIGTERM for this generation. */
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
	/** Budgets the watcher enforces for this child. Absent means unbounded. */
	timeoutBudget?: SubagentTimeoutBudget;
	/** Mirrors the agent's `on-timeout` policy for the result the parent reads. */
	timeoutBlocksResume?: boolean;
	/** Percentage of a configured budget reserved for the report-only continuation. */
	timeoutWarnThreshold?: number;
	/** Set once the watcher has interrupted this run for its report-only continuation. */
	timeoutWrapUp?: { kind: SubagentTimeoutKind; seconds: number; threshold: number };
	/** True after the interrupted generation has been replaced by the continuation. */
	timeoutWrapUpMode?: boolean;
	/** Fixed hard deadline for the budget that triggered the wrap-up. */
	timeoutWrapUpDeadlineAt?: number;
	/** Last time the child's session file grew or its progress stamp changed, for the idle budget. */
	lastProgressAt?: number;
	/** Last child progress stamp the watcher read; empty while the child has recorded none. */
	progressStamp?: string;
	/** Set once the watcher has decided to kill this child on a budget. */
	timeoutExpiry?: { kind: SubagentTimeoutKind; seconds: number };
	/** Pending SIGKILL escalation for a timeout kill. */
	timeoutKillTimer?: ReturnType<typeof setTimeout>;
	/** Set when closing a pane child's surface failed, so the kill may not have taken. */
	timeoutKillFailed?: boolean;
	resultOwner?: { kind: CompletedDelivery; ownerId: string };
	completionPromise?: Promise<SubagentResult>;
	spawnWidthSlotAcquired?: boolean;
	surface?: string;
	childProcess?: BackgroundChildProcess;
	/** The herdr-core terminal a background child runs in, when one hosts it (README "herdr-core children"). */
	hostedTerminal?: string;
	/** Why a background child that a herdr-core terminal should host runs as a plain process instead. */
	backgroundHostFallback?: string;
	stderrTail?: string;
	stdoutTail?: string;
	startTime: number;
	sessionFile: string;
	launchEntryCount?: number;
	messageCount?: number;
	toolUses?: number;
	totalTokens?: number;
	/** Snapshot of the latest assistant message's usage total, for context-window ratio display. */
	contextTokens?: number;
	modelContextWindow?: number;
	/** Resolved provider/model ID without the thinking level: the exact model identity the child runs. */
	model?: string;
	/** Resolved provider/model:thinking ref for this child, for display in the widget/overlay. */
	modelRef?: string;
	/** Exact launch contract reused by an internal timeout wrap-up restart. */
	launchMetadata?: StoredSubagentLaunchMetadata;
	/** The PI_SUBAGENT_PARENT_INBOX this run got at launch or resume; its timeout wrap-up restart gets the same. */
	parentInbox?: string;
	/** The PI_SUBAGENT_TREE_DIR this run got at launch or resume; its timeout wrap-up restart gets the same. */
	treeDirectory?: string;
	contextLabel?: string;
	activity?: string;
	taskPreview?: string;
	lastAssistantText?: string;
	lastSessionSize?: number;
	pendingToolCount?: number;
	abortController?: AbortController;
	allowSteerDelivery?: boolean;
	shutdownTimer?: ReturnType<typeof setTimeout>;
	doneSentinelFile?: string;
	/** Verified fan-out (ticket 07): run dir of the supervised fan-out this entry fronts. */
	verifiedRunDir?: string;
	/** Verified fan-out: durable run id (manifest name). */
	verifiedRunId?: string;
	/** Verified fan-out: this session observes the run but is not an
	 * authorized recipient, so it may not cancel the run. */
	verifiedRunCancelDenied?: boolean;
	zellijTarget?: { sessionName: string; parentPaneId: number };
	surfaceClosePromise?: Promise<void>;
	/** The child worktree this child runs in, with the claim the parent holds until the run ends. */
	worktree?: RunningChildWorktree;
	/** Set when the launch tried a child worktree and the child runs in its source folder instead. */
	worktreeFallback?: WorktreeFallback;
	/** Why the runtime cannot be sure it stopped the child (a pane close that failed); a worktree child then keeps its folder. */
	stopUnprovenReason?: string;
}

/** Why a launch that tried a child worktree runs in its source folder instead; the parent is told in the tool result. */
export interface WorktreeFallback {
	/** The child's source folder, where it runs and edits. */
	folder: string;
	/** Completes "not in a child worktree: <reason>". */
	reason: string;
}

/**
 * A worktree child's ownership while it runs: the parent holds the claim on
 * the records folder from creation until the run's capture is done, and
 * releases it then.
 */
export interface RunningChildWorktree {
	claim: Claim;
	/** The record as last written; the run-end work replaces it with each lifecycle state. */
	record: WorktreeRecord;
	recordsFolder: string;
	/** Git common dir of the repository, where captures and branch reads run. */
	commonDir: string;
}

export interface StartedSubagentToolDetails {
	/**
	 * The child's own inbox (ADR 0006), recorded also for a `no-session` child,
	 * which exposes no resumable `sessionFile`.
	 */
	inbox?: string;
	/**
	 * The inbox of the session that launched or resumed the child. A session
	 * that runs again with empty caches knows its children by the records whose
	 * `parentInbox` is its own inbox (`src/session/child-launch-records.ts`), so
	 * a fork child's inherited copy of its parent's launches does not count.
	 */
	parentInbox?: string;
	/**
	 * The agent file the child was launched from, which its parent's
	 * `message-from` matches; absent for a launch without one.
	 */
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
	/** Which budget the runtime killed this child on, when it did. */
	timedOut?: SubagentTimeoutKind;
	/** The budget, in seconds, that expired. */
	timedOutAfter?: number;
	/** True when the agent's `on-timeout` policy refuses a resume. */
	timeoutBlocksResume?: boolean;
	/** True when the runtime could not confirm the child's processes stopped. */
	timeoutKillFailed?: boolean;
	/** The soft deadline that interrupted work and started a report-only continuation. */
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
	/** True when the runtime could not confirm the pinging child's processes stopped. */
	timeoutKillFailed?: boolean;
}

export interface WidgetThemeLike {
	fg(tone: string, text: string): string;
	bold(text: string): string;
}

export interface WidgetTuiLike {
	terminal?: {
		columns?: number;
	};
}
