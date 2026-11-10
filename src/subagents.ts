import { registerOutstandingWorkReporting } from "./runtime/work-reporting.ts";
import { registerDelegatedCacheWarming } from "./runtime/cache-warming-provider.ts";
import type { ExtensionAPI, ExtensionContext, MessageEndEvent, ToolCallEvent } from "@earendil-works/pi-coding-agent";
import type { AgentListEntry, AgentListRenderOptions } from "./agents/agent-list.ts";
import {
	getAgentListEntries as getAgentListEntriesFromDefinitions,
	getAgentListSignature,
	renderAgentListReminder,
} from "./agents/agent-list.ts";
import type { AgentDefaults } from "./agents/definitions.ts";
import { registeredModelCheck } from "./agents/model-refs.ts";
import {
	getEffectiveAgentDefinitions,
	loadAgentDefaults as loadAgentDefaultsFromDefinitions,
} from "./agents/definitions.ts";
import {
	getSubagentAgentOverrideError,
	getSubagentAgentRequirementError,
	resolveSubagentBlocking,
	resolveSubagentNoSession,
} from "./launch/policy.ts";
import { resolveSubagentCwd } from "./launch/runtime-paths.ts";
import { getNoSessionSeedMode } from "./launch/seed-child-session.ts";
import { initializeSpawnWidthForSession } from "./runtime/spawn-width.ts";
import { publishRunningSubagentCount } from "./runtime/nested-lifecycle.ts";
import { parseSpawnEnv } from "./spawn/policy.ts";

export { resolveSubagentConfigDir } from "./launch/runtime-paths.ts";

import { isMuxAvailable, muxSetupHint } from "./mux.ts";
import { formatElapsed } from "./runtime/elapsed-format.ts";
import { parentMessageSink, resumeParentDelivery } from "./runtime/parent-delivery.ts";
import { durableTurnEnabled, installDurableTurn, wakeDurableTurn } from "./runtime/durable-turn.ts";
import { onExitSignal } from "./runtime/exit-signals.ts";
import { watchEscapeForSteers } from "./runtime/steer-survives-escape.ts";
import { scheduleLeftoverJobSweep } from "./runtime/background-job-leftover-sweep.ts";
import { scheduleLeftoverWorktreeSweep, type SweepNoticeLevel } from "./runtime/worktree-leftover-sweep.ts";
import { registerSubagentStatusTool } from "./tools/subagent-status-tool.ts";
import { registerBackgroundCommandTool } from "./tools/background-command.ts";
import { stopBackgroundJobsAtSessionEnd } from "./runtime/background-jobs-session-end.ts";
import { confirmDeliveryInTranscript } from "./runtime/transcript-delivery.ts";
import {
	getLaunchedSubagentResult,
	getShellReadyDelayMs,
	getWatcherSignal,
	keepSubagentsAcrossReload,
	launchBackgroundSubagent,
	launchSubagent,
	moduleAbortController,
	renewParentExit,
	runningSubagents,
	shutdownSubagentsForParentExit,
	startParentExit,
	startWidgetRefresh,
	stopRunningSubagent,
	watchBackgroundSubagent,
	watchSubagent,
	widgetManager,
	wireSubagentSteerBack,
} from "./runtime/wiring.ts";
import {
	resolveEffectiveSessionMode as resolveEffectiveSessionModeFromSessionFiles,
	resolveTaskSessionMode as resolveTaskSessionModeFromSessionFiles,
	type SubagentSessionMode,
} from "./session/session-files.ts";
import type { SubagentParamsInput } from "./types.ts";

export {
	getCompletedSubagentResultForTest,
	getLaunchedSubagentResultForTest,
	getShellReadyDelayMs,
	getStartedSubagentDetailsForTest,
	renderSubagentWidgetForTest,
	resetSubagentStateForTest,
	routeDetachedSubagentCompletionForTest,
	setRunningSubagentForTest,
	shutdownSubagentsForTest,
	waitForSubagentForTest,
} from "./runtime/wiring.ts";

import { traceSubagentLaunch } from "./launch/trace.ts";
import { classifyAssistantMessageForMixedBatch } from "./runtime/batch-classifier.ts";
import {
	markSubagentBatchBlocking,
	requestSubagentBatchStop,
	resetSubagentBatchStopRequest,
	stopAfterCurrentSubagentBatch,
} from "./runtime/state.ts";
import { registerSubagentMessageRenderers } from "./tools/message-renderers.ts";
import { registerParentMessaging } from "./tools/parent-messaging.ts";
import { registerSubagentResumeTool } from "./tools/resume-tool.ts";
import { isHeadlessLaunchSession, markInitialPromptLaunchComplete } from "./tools/startup-invocation.ts";
import { readSubagentCallInput } from "./tools/subagent-call-input.ts";
import { registerSubagentCoreTools } from "./tools/subagent-tools.ts";
import { registerSubagentsView } from "./tools/subagents-view.ts";
import { BACKGROUND_COMMAND_TOOL_NAME, SUBAGENT_MESSAGE_TOOL_NAME, SUBAGENT_TOOL_NAME } from "./tools/tool-names.ts";
import { adoptVerifiedRuns } from "./vf/run/adopt.ts";
import { createOrchestratorController } from "./runtime/orchestrator-controller.ts";

export * from "./testing/test-helpers.ts";

function loadAgentDefaults(agentName: string, cwdHint?: string | null, baseCwd = process.cwd()): AgentDefaults | null {
	return loadAgentDefaultsFromDefinitions(agentName, cwdHint, baseCwd, resolveSubagentCwd);
}

function getAgentListEntries(baseCwd = process.cwd()): AgentListEntry[] {
	const callerEnv = parseSpawnEnv(process.env);

	return getAgentListEntriesFromDefinitions(baseCwd, resolveTaskSessionMode, {
		callerAgent: callerEnv.callerAgent,
		callerSpawnable: callerEnv.callerSpawnable,
	});
}

function resolveEffectiveSessionMode(
	params: Partial<SubagentParamsInput>,
	agentDefs: AgentDefaults | null,
): SubagentSessionMode {
	return resolveEffectiveSessionModeFromSessionFiles(params, agentDefs);
}

function resolveTaskSessionMode(agentDefs: AgentDefaults | null): SubagentSessionMode {
	return resolveTaskSessionModeFromSessionFiles(agentDefs, resolveSubagentNoSession, getNoSessionSeedMode);
}

let lastAmbientRosterSignature: string | null = null;

interface PendingAmbientRoster {
	signature: string;
	content: string;
	entries: AgentListEntry[];
	supersedes?: true;
}

interface AmbientRosterDetails {
	entries: AgentListEntry[];
	signature: string;
	supersedes?: true;
}

let pendingAmbientRoster: PendingAmbientRoster | null = null;

/** The hidden roster message delivered before the next agent turn; `supersedes` is present only when set. */
function buildAmbientRosterResult(roster: PendingAmbientRoster) {
	const details: AmbientRosterDetails = {
		entries: roster.entries,
		signature: roster.signature,
	};

	if (roster.supersedes) details.supersedes = true;

	return {
		message: {
			customType: "subagent_roster",
			content: roster.content,
			display: false,
			details,
		},
	};
}

function muxUnavailableResult(kind: "subagents" | "tab-title" = "subagents") {
	const text =
		kind === "tab-title"
			? `Terminal multiplexer not available. ${muxSetupHint()}`
			: `Subagents require a supported terminal multiplexer. ${muxSetupHint()}`;

	return {
		content: [{ type: "text" as const, text }],
		details: { error: "mux not available" },
	};
}

function attachWidgetContext(ctx: ExtensionContext) {
	widgetManager.attachContext(ctx);
}

function applySubagentLineage(ctx: ExtensionContext) {
	const parentSession = process.env.PI_SUBAGENT_PARENT_SESSION?.trim();

	if (!parentSession) return;
	const header = ctx.sessionManager.getHeader?.();

	if (!header || header.parentSession) return;
	header.parentSession = parentSession;
}

/** Verified fan-outs outlive their parent session: deliver finished results exactly once and re-watch live runs. */
function adoptVerifiedRunsAtSessionStart(pi: ExtensionAPI, ctx: ExtensionContext): void {
	const sessionFile = ctx.sessionManager.getSessionFile?.() ?? "";
	// Through the parent sink, like every other child result: a watched run's result survives Escape.
	adoptVerifiedRuns(parentMessageSink(pi), ctx.cwd, {
		sessionId: ctx.sessionManager.getSessionId?.() ?? "",
		// In print mode a startup steer must not trigger a model turn: the
		// `-p` process has its own single prompt to run, and triggering a
		// second turn at session start crashes some extensions' stale
		// captured contexts.
		triggerTurn: ctx.mode !== "print",
		confirmPersisted: sessionFile ? (deliveryId) => confirmDeliveryInTranscript(sessionFile, deliveryId) : undefined,
		updateWidget: () => widgetManager.update(),
		// A legacy run this version refuses to drive: the user learns what to clean by hand.
		// A stale context reports false, and the next start of this session shows it.
		notify: (message) => showSessionStartNotice(ctx, message, "warning", "verified-run"),
	}).catch(() => {
		// Adoption is best-effort at startup; a failure must never block
		// the session from starting.
	});
}

/**
 * Show a notice from work that runs after session start: the leftover worktree
 * sweep or verified-run adoption. Returns whether the session's screen got it.
 */
function showSessionStartNotice(
	ctx: ExtensionContext,
	message: string,
	level: SweepNoticeLevel,
	source: "worktree-sweep" | "background-job-sweep" | "verified-run",
): boolean {
	try {
		ctx.ui.notify(message, level);

		return true;
	} catch (error) {
		// The session that started the work was replaced or reloaded while it ran, so its
		// context is stale and has no screen left; the trace log keeps the notice.
		traceSubagentLaunch(`${source}.notice-undelivered`, { message, level, error: String(error) });

		return false;
	}
}

/** Roster update for a catalog that currently filters to zero visible entries. */
function refreshEmptyAgentListRoster(
	ctx: ExtensionContext,
	entries: AgentListEntry[],
	signature: string,
	rosterOptions: AgentListRenderOptions,
): void {
	const hasDescribedAgents = getEffectiveAgentDefinitions(ctx.cwd).some((agent) => agent.description?.trim());

	if (!hasDescribedAgents && lastAmbientRosterSignature === null) {
		pendingAmbientRoster = null;

		return;
	}

	if (signature === lastAmbientRosterSignature) {
		pendingAmbientRoster = null;

		return;
	}

	pendingAmbientRoster = {
		signature,
		content: renderAgentListReminder(entries, rosterOptions),
		entries,
		supersedes: true,
	};
}

/** Roster update for a catalog with visible entries; a reload supersedes the roster the model already saw. */
function updatePendingAmbientRoster(
	entries: AgentListEntry[],
	signature: string,
	rosterOptions: AgentListRenderOptions,
	reload: boolean,
): void {
	if (signature === lastAmbientRosterSignature) {
		pendingAmbientRoster = null;

		return;
	}

	pendingAmbientRoster = {
		signature,
		content: renderAgentListReminder(entries, rosterOptions),
		entries,
		supersedes: reload ? true : undefined,
	};
}

/**
 * Classify the batch before parallel tool execution. Only blocking subagent
 * launches/resumes establish a wait barrier; ordinary sibling tools keep
 * async launches detached and the parent turn running.
 */
function classifyMixedBatchAtMessageEnd(event: MessageEndEvent): void {
	const message = event?.message;

	if (!message) return;
	classifyAssistantMessageForMixedBatch(message, (agent, cwd) => (agent ? loadAgentDefaults(agent, cwd) : null));
}

/**
 * Batch-side classification of a parent's subagent tool call. Pi validates
 * tool arguments before this event, so a rejected input is not a launch this
 * hook can classify; a rejected or override-rejected call also carries no
 * batch semantics. A classified call either marks the batch blocking (sync
 * agent) or requests the batch stop (async agent).
 */
function classifySubagentToolCall(event: ToolCallEvent): Record<string, never> {
	if (event.toolName !== SUBAGENT_TOOL_NAME) return {};
	const input = readSubagentCallInput(event.input);

	// Pi validates tool arguments before this event, so a rejected input
	// is not a launch this hook can classify.
	if (!input) return {};
	const agentDefs = input.agent !== undefined ? loadAgentDefaults(input.agent, input.cwd) : null;

	const agentError = getSubagentAgentRequirementError(input, agentDefs);
	const agentOverrideError = getSubagentAgentOverrideError(input, agentDefs);

	if (!agentError && !agentOverrideError) {
		if (resolveSubagentBlocking(input, agentDefs)) {
			markSubagentBatchBlocking();
		} else {
			requestSubagentBatchStop();
		}
	}

	return {};
}

export default function subagentsExtension(pi: ExtensionAPI) {
	// Register nothing when the user has no named agents. The factory re-runs
	// on every session replacement (/new, /resume, /fork) and on /reload, so
	// creating an agent file and starting a session restores the full surface.
	if (getEffectiveAgentDefinitions().length === 0) return;

	publishRunningSubagentCount(() => runningSubagents.size);
	// Before any session_start handler: reports held across a /reload are sent from one.
	watchEscapeForSteers(pi);
	installDurableTurn(pi);
	const workReporting = registerOutstandingWorkReporting(pi);
	// Pi can reuse this factory after /new or /resume without reloading the
	// module. The old module controller can already be aborted at that point.
	const cacheWarmingLifetime = new AbortController();
	renewParentExit();
	registerDelegatedCacheWarming(pi, cacheWarmingLifetime.signal, () => stopAfterCurrentSubagentBatch);

	const orchestrator = createOrchestratorController(pi, {
		environment: process.env,
		getRunningSubagentCount: () => runningSubagents.size,
	});

	let latestContext: ExtensionContext | undefined;

	// Capture the UI context early so the widget keeps a stable slot above tasks.
	pi.on("session_start", (event, ctx) => {
		initializeSpawnWidthForSession();
		void workReporting.start(ctx);
		latestContext = ctx;
		resetSubagentBatchStopRequest();
		applySubagentLineage(ctx);
		attachWidgetContext(ctx);
		// After a /reload, reports of children that ran on come to this runtime.
		resumeParentDelivery(pi);

		if (event.reason === "reload" && ctx.hasUI && runningSubagents.size > 0) startWidgetRefresh();
		orchestrator.handleSessionStart(ctx, event.reason);
		adoptVerifiedRunsAtSessionStart(pi, ctx);
		scheduleLeftoverWorktreeSweep(ctx, (message, level) =>
			showSessionStartNotice(ctx, message, level, "worktree-sweep"),
		);
		scheduleLeftoverJobSweep(ctx, (message, level) => {
			// A top-level `pi -p` has no screen: stderr is its only channel, as for the session-end warnings.
			if (ctx.hasUI) showSessionStartNotice(ctx, message, level, "background-job-sweep");
			else console.warn(`[pi-subagents] ${message}`);
		});

		if (!shouldRegister(SUBAGENT_TOOL_NAME)) return;

		// Reset the cached signature on every fresh session so module-level state
		// does not leak between sessions. The reload path still uses the cached
		// signature to avoid duplicating the notification within the same session.
		if (event.reason !== "reload") {
			lastAmbientRosterSignature = null;
		}

		const entries = getAgentListEntries(ctx.cwd);
		const signature = getAgentListSignature(entries);

		// A headless parent awaits every launch, and a durable-turn parent awaits
		// `llm-as-a-verifier` launches (`subagent-batch-launch.ts`), so the roster
		// must not promise a later report the model would otherwise plan around.
		const rosterOptions = {
			awaitAllLaunches: isHeadlessLaunchSession(ctx),
			awaitVerifierLaunches: durableTurnEnabled(ctx.mode),
			isKnownModel: registeredModelCheck(ctx.modelRegistry),
			messaging: pi.getActiveTools().includes(SUBAGENT_MESSAGE_TOOL_NAME),
			backgroundCommand: pi.getActiveTools().includes(BACKGROUND_COMMAND_TOOL_NAME),
		};

		if (entries.length === 0) {
			refreshEmptyAgentListRoster(ctx, entries, signature, rosterOptions);

			return;
		}

		updatePendingAmbientRoster(entries, signature, rosterOptions, event.reason === "reload");
	});

	pi.on("before_agent_start", (event) => {
		const rosterResult = pendingAmbientRoster ? buildAmbientRosterResult(pendingAmbientRoster) : undefined;

		if (pendingAmbientRoster) {
			lastAmbientRosterSignature = pendingAmbientRoster.signature;
			pendingAmbientRoster = null;
		}

		const orchestratorResult = orchestrator.beforeAgentStart(event);

		if (!rosterResult && !orchestratorResult) return undefined;

		return {
			...rosterResult,
			...orchestratorResult,
		};
	});

	pi.on("input", () => {
		resetSubagentBatchStopRequest();

		return { action: "continue" as const };
	});

	pi.on("message_end", (event) => {
		classifyMixedBatchAtMessageEnd(event);
	});

	pi.on("tool_call", (event) => {
		const orchestratorResult = orchestrator.handleToolCall(event);

		if (orchestratorResult) return orchestratorResult;

		return classifySubagentToolCall(event);
	});

	pi.on("session_tree", (_event, ctx) => {
		orchestrator.handleSessionTree(ctx);
	});

	pi.on("turn_start", () => {
		resetSubagentBatchStopRequest();
	});

	pi.on("agent_end", () => {
		resetSubagentBatchStopRequest();
		markInitialPromptLaunchComplete();
	});

	/** The parent's exit work when an exit signal started it (`exit-signals.ts`), before `session_shutdown`. */
	let parentExit: Promise<void> | undefined;
	let removeExitSignal: (() => void) | undefined;

	async function endParentSession(ctx: ExtensionContext): Promise<void> {
		// Synchronously first: on an exit signal, every subagent wait must end as a parent exit (`wait-result.ts`)
		// before Pi's signal handler aborts the running tool call.
		startParentExit();
		cacheWarmingLifetime.abort();
		await workReporting.stop();
		orchestrator.handleSessionShutdown(ctx);
		moduleAbortController.abort();
		widgetManager.reset();
		resetSubagentBatchStopRequest();
		// A held print-mode run ends here, not only at `session_shutdown`, which Pi emits after the run ends.
		wakeDurableTurn();
		// Children and background jobs end with the session (ADR 0007); both stops are bounded.
		await Promise.all([shutdownSubagentsForParentExit(), stopBackgroundJobsAtSessionEnd()]);

		if (ctx.hasUI) {
			ctx.ui.setWidget("subagent-status", undefined);
		}
	}

	pi.on("session_start", (_event, ctx) => {
		parentExit = undefined;
		renewParentExit();
		removeExitSignal?.();
		removeExitSignal = onExitSignal(ctx.mode, () => {
			parentExit ??= endParentSession(ctx);
		});
	});

	// Clean up on real session shutdown. Pi also emits this event for the
	// coordinator-only turn stop after async launches; that must not kill the
	// children that the stop was created to leave running. A /reload keeps the
	// process, so it keeps the children and their claims too.
	pi.on("session_shutdown", async (event, ctx) => {
		traceSubagentLaunch("session.shutdown", {
			coordinatorOnlyTurnStop: stopAfterCurrentSubagentBatch,
			eventKeys: Object.keys(event),
			running: runningSubagents.size,
		});

		if (stopAfterCurrentSubagentBatch && !event.reason) {
			resetSubagentBatchStopRequest();

			return;
		}

		removeExitSignal?.();
		removeExitSignal = undefined;

		if (event.reason === "reload") {
			cacheWarmingLifetime.abort();
			await workReporting.stop();
			orchestrator.handleSessionShutdown(ctx);
			moduleAbortController.abort();
			resetSubagentBatchStopRequest();
			keepSubagentsAcrossReload(pi);

			if (ctx.hasUI) ctx.ui.setWidget("subagent-status", undefined);

			return;
		}

		// An exit signal already started the exit work; any other shutdown runs it now.
		const started = parentExit;
		parentExit = undefined;
		await (started ?? endParentSession(ctx));
	});

	// Tools denied via PI_DENY_TOOLS env var (set by parent agent based on frontmatter)
	const deniedTools = new Set(
		(process.env.PI_DENY_TOOLS ?? "")
			.split(",")
			.map((s) => s.trim())
			.filter(Boolean),
	);

	const shouldRegister = (name: string) => !deniedTools.has(name);

	registerSubagentCoreTools(pi, shouldRegister, {
		loadAgentDefaults: (agentName, cwd) => (agentName ? loadAgentDefaults(agentName, undefined, cwd) : null),
		resolveEffectiveSessionMode,
		resolveTaskSessionMode,
		launchBackgroundSubagent,
		launchSubagent,
		watchBackgroundSubagent,
		watchSubagent,
		getWatcherSignal,
		wireSubagentSteerBack,
		startWidgetRefresh,
		getLaunchedSubagentResult,
		stopRunningSubagent,
		muxUnavailableResult: () => muxUnavailableResult("tab-title"),
	});

	// A resumed worktree child's claim is taken with the id of the session that resumes it.
	const getParentSession = () =>
		latestContext && {
			sessionId: latestContext.sessionManager.getSessionId(),
			sessionFile: latestContext.sessionManager.getSessionFile(),
		};

	registerSubagentResumeTool(pi, shouldRegister, {
		getShellReadyDelayMs,
		isMuxAvailable,
		watchBackgroundSubagent,
		watchSubagent,
		getWatcherSignal,
		wireSubagentSteerBack,
		startWidgetRefresh,
		getLaunchedSubagentResult,
		runningSubagents,
		getParentSession,
		getContextWindow: (modelRef) => widgetManager.resolveModelContextWindow(modelRef),
		modelRegistry: {
			getAvailable: () => latestContext?.modelRegistry.getAvailable() ?? [],
		},
	});

	registerParentMessaging(pi, shouldRegister);
	registerSubagentStatusTool(pi, shouldRegister);

	// With the spawning tools: a parent keeps its tool calls short for its children's messages (ADR 0007).
	if (shouldRegister(SUBAGENT_TOOL_NAME)) registerBackgroundCommandTool(pi, shouldRegister);
	registerSubagentMessageRenderers(pi, formatElapsed);

	registerSubagentsView(pi, {
		getShellReadyDelayMs,
		isMuxAvailable,
		watchBackgroundSubagent,
		watchSubagent,
		getWatcherSignal,
		startWidgetRefresh,
		getContextWindow: (modelRef: string) => widgetManager.resolveModelContextWindow(modelRef),
		runningSubagents,
		getParentSession,
		pi,
		wireSubagentSteerBack,
		orchestrator,
	});
}
