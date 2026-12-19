import { registerOutstandingWorkReporting } from "./runtime/work-reporting.ts";
import { registerDelegatedCacheWarming } from "./runtime/cache-warming-provider.ts";
import type { ExtensionAPI, ExtensionContext, MessageEndEvent, ToolCallEvent } from "@earendil-works/pi-coding-agent";
import type { AgentList } from "./agents/agent-list.ts";
import { noticeHiddenInteractiveAgents } from "./agents/herdr-app-notice.ts";
import {
	getAgentListEntries as getAgentListEntriesFromDefinitions,
	renderAgentListSection,
} from "./agents/agent-list.ts";
import { agentListFailureReporter, agentListInTranscript, SUBAGENTS_SECTION } from "./agents/roster-section.ts";
import { topLevelMessageRulesSection } from "./tools/message-rules-section.ts";
import { applyPromptSections } from "./tools/prompt-sections.ts";
import type { AgentDefaults } from "./agents/definitions.ts";
import { registeredModelCheck } from "./agents/model-refs.ts";
import {
	getEffectiveAgentDefinitions,
	hasAgentDefinitionFiles,
	loadAgentDefaults as loadAgentDefaultsFromDefinitions,
} from "./agents/definitions.ts";
import { type ProjectTrustSource, trustedAgentProjectCwd } from "./agents/project-agent-trust.ts";
import {
	getHerdrAppLaunchError,
	getSubagentAgentRequirementError,
	resolveSubagentBlocking,
	resolveSubagentNoSession,
} from "./launch/policy.ts";
import { resolveSubagentCwd } from "./launch/runtime-paths.ts";
import { getNoSessionSeedMode } from "./launch/seed-child-session.ts";
import { getSpawnWidthConfigError, initializeSpawnWidthForSession } from "./runtime/spawn-width.ts";
import { publishRunningSubagentCount } from "./runtime/nested-lifecycle.ts";
import { parseSpawnEnv } from "./spawn/policy.ts";

import { isHerdrAppSetup, isMuxAvailable, releaseGroupedPlacement } from "./mux.ts";
import { formatElapsed } from "./runtime/elapsed-format.ts";
import { parentMessageSink, resumeParentDelivery } from "./runtime/parent-delivery.ts";
import { durableTurnEnabled, installDurableTurn, wakeDurableTurn } from "./runtime/durable-turn.ts";
import { onExitSignal } from "./runtime/exit-signals.ts";
import { watchEscapeForSteers } from "./runtime/steer-survives-escape.ts";
import { scheduleLeftoverJobSweep } from "./runtime/background-job-leftover-sweep.ts";
import { scheduleOrphanSidecarSweep } from "./runtime/orphan-sidecar-sweep.ts";
import { scheduleHostedTerminalSweep } from "./runtime/hosted-terminal-sweep.ts";
import { scheduleLeftoverWorktreeSweep, type SweepNoticeLevel } from "./runtime/worktree-leftover-sweep.ts";
import { registerSubagentStatusTool } from "./tools/subagent-status-tool.ts";
import { registerBackgroundCommandTool } from "./tools/background-command.ts";
import { registerBackgroundExitRenderer } from "./tools/background-exit-render.ts";
import { stopBackgroundJobsAtSessionEnd } from "./runtime/background-jobs-session-end.ts";
import { runningJobCount } from "./runtime/background-jobs.ts";
import { removeSessionJobLogsAtEnd } from "./runtime/background-job-log-retention.ts";
import { jobRecordsDir } from "./runtime/background-job-records.ts";
import { noteJobLogSession } from "./runtime/job-log-folders.ts";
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
import { registerSubagentMessageToolRenderer } from "./tools/subagent-message-render.ts";
import { registerParentMessaging } from "./tools/parent-messaging.ts";
import { registerSubagentResumeTool } from "./tools/resume-tool.ts";
import { isHeadlessLaunchSession } from "./tools/startup-invocation.ts";
import { isBatchCallInput, readSubagentCallInput } from "./tools/subagent-call-input.ts";
import { registerSubagentCoreTools } from "./tools/subagent-tools.ts";
import { registerSubagentsView } from "./tools/subagents-view.ts";
import { registerJobsView } from "./tools/jobs/jobs-view.ts";
import { installPanelCollapse } from "./runtime/panel-collapse.ts";
import { loadKeybindings } from "./runtime/extension-keybindings.ts";
import { installSettingsDefaults } from "./runtime/settings-defaults.ts";
import { childHelperOwnsExecCommand, childHelperOwnsSessionBash } from "./tools/child-exec-command-owner.ts";
import { registerSessionBash } from "./tools/session-bash.ts";
import { closeBashMoves } from "./runtime/foreground-bash-calls.ts";
import { isCoordinatorOnlyTurnStop } from "./runtime/coordinator-turn-stop.ts";
import { EXEC_COMMAND_TOOL_NAME, SUBAGENT_MESSAGE_TOOL_NAME, SUBAGENT_TOOL_NAME } from "./tools/tool-names.ts";
import { adoptVerifiedRuns } from "./vf/run/adopt.ts";
import { createOrchestratorController } from "./runtime/orchestrator-controller.ts";
import { registerSwarmMode } from "./swarm/swarm-mode.ts";
import { outstandingWork } from "./runtime/outstanding-work.ts";
import { countLiveChildRecords } from "./runtime/tree-members.ts";
import { readProcessLivenessRows } from "./runtime/process-liveness-rows.ts";
import { topLevelTreeDirectory } from "./runtime/tree-identity.ts";

export * from "./testing/test-helpers.ts";

function loadAgentDefaults(agentName: string, cwdHint: string | null | undefined, trustSource: ProjectTrustSource) {
	return loadAgentDefaultsFromDefinitions(
		agentName,
		cwdHint,
		trustSource.cwd,
		resolveSubagentCwd,
		trustedAgentProjectCwd(trustSource),
	) satisfies AgentDefaults | null;
}

function getAgentListEntries(ctx: ProjectTrustSource & Pick<ExtensionContext, "hasUI">) {
	const callerEnv = parseSpawnEnv(process.env);

	return getAgentListEntriesFromDefinitions(ctx.cwd, trustedAgentProjectCwd(ctx), resolveTaskSessionMode, {
		callerAgent: callerEnv.callerAgent,
		callerSpawnable: callerEnv.callerSpawnable,
		callerHasUI: ctx.hasUI,
	}) satisfies AgentList;
}

function resolveEffectiveSessionMode(params: Partial<SubagentParamsInput>, agentDefs: AgentDefaults | null) {
	return resolveEffectiveSessionModeFromSessionFiles(params, agentDefs) satisfies SubagentSessionMode;
}

function resolveTaskSessionMode(agentDefs: AgentDefaults | null) {
	return resolveTaskSessionModeFromSessionFiles(
		agentDefs,
		resolveSubagentNoSession,
		getNoSessionSeedMode,
	) satisfies SubagentSessionMode;
}

function attachWidgetContext(ctx: ExtensionContext) {
	widgetManager.attachContext(ctx);
}

function applySubagentLineage(ctx: ExtensionContext) {
	const parentSession = process.env.PI_SUBAGENT_PARENT_SESSION?.trim();

	if (!parentSession) return;
	const header = ctx.sessionManager.getHeader();

	if (!header || header.parentSession) return;
	header.parentSession = parentSession;
}

function adoptVerifiedRunsAtSessionStart(pi: ExtensionAPI, ctx: ExtensionContext, warn: (message: string) => void) {
	const sessionFile = ctx.sessionManager.getSessionFile?.() ?? "";
	const { cwd, hasUI } = ctx;
	adoptVerifiedRuns(parentMessageSink(pi), cwd, {
		sessionId: ctx.sessionManager.getSessionId?.() ?? "",
		triggerTurn: ctx.mode !== "print",
		confirmPersisted: sessionFile ? (deliveryId) => confirmDeliveryInTranscript(sessionFile, deliveryId) : undefined,
		updateWidget: () => widgetManager.update(),
		notify: (message) => showSessionStartNotice(ctx, message, "warning", "verified-run"),
	}).catch((error: Error) => {
		const message = `Could not adopt verified runs in ${cwd}: ${error.message}`;

		if (!hasUI || !showSessionStartNotice(ctx, message, "warning", "verified-run")) warn(`[pi-subagents] ${message}`);
	});
}

function showSessionStartNotice(
	ctx: ExtensionContext,
	message: string,
	level: SweepNoticeLevel,
	source:
		| "worktree-sweep"
		| "background-job-sweep"
		| "orphan-sidecar-sweep"
		| "verified-run"
		| "spawn-width"
		| "herdr-app",
) {
	try {
		ctx.ui.notify(message, level);

		return true;
	} catch (error) {
		traceSubagentLaunch(`${source}.notice-undelivered`, { message, level, error: String(error) });

		return false;
	}
}

function renderSessionRoster(pi: ExtensionAPI, ctx: ExtensionContext) {
	const { entries, hiddenInteractive } = getAgentListEntries(ctx);

	noticeHiddenInteractiveAgents(ctx.sessionManager.getSessionId(), hiddenInteractive, (message) =>
		showSessionStartNotice(ctx, message, "warning", "herdr-app"),
	);

	if (entries.length === 0) {
		const hasDescribedAgents = getEffectiveAgentDefinitions(ctx.cwd, {
			trustedProjectCwd: trustedAgentProjectCwd(ctx),
		}).some((agent) => agent.description?.trim());

		if (!hasDescribedAgents) return undefined;
	}

	return renderAgentListSection(entries, {
		awaitAllLaunches: isHeadlessLaunchSession(ctx),
		awaitVerifierLaunches: durableTurnEnabled(ctx.mode),
		isKnownModel: registeredModelCheck(ctx.modelRegistry),
		messaging: pi.getActiveTools().includes(SUBAGENT_MESSAGE_TOOL_NAME),
		backgroundCommand: pi.getActiveTools().includes(EXEC_COMMAND_TOOL_NAME),
	});
}

function classifyMixedBatchAtMessageEnd(
	event: MessageEndEvent,
	ctx: ProjectTrustSource & Pick<ExtensionContext, "hasUI">,
) {
	const message = event?.message;

	if (!message) return;
	classifyAssistantMessageForMixedBatch(
		message,
		(agent, cwd) => (agent ? loadAgentDefaults(agent, cwd, ctx) : null),
		() => ctx.hasUI && !isHerdrAppSetup(),
	);
}

function classifySubagentToolCall(event: ToolCallEvent, ctx: ProjectTrustSource & Pick<ExtensionContext, "hasUI">) {
	if (event.toolName !== SUBAGENT_TOOL_NAME) return {} satisfies Record<string, never>;

	if (isBatchCallInput(event.input)) return {} satisfies Record<string, never>;
	const input = readSubagentCallInput(event.input);

	if (!input) return {} satisfies Record<string, never>;
	const agentDefs = input.agent !== undefined ? loadAgentDefaults(input.agent, input.cwd, ctx) : null;

	const agentError =
		getSubagentAgentRequirementError(input, agentDefs) ?? getHerdrAppLaunchError(input, agentDefs, ctx.hasUI);

	if (!agentError) {
		if (resolveSubagentBlocking(input, agentDefs)) {
			markSubagentBatchBlocking();
		} else {
			requestSubagentBatchStop();
		}
	}

	return {} satisfies Record<string, never>;
}

function deniedToolNames() {
	return new Set(
		(process.env.PI_DENY_TOOLS ?? "")
			.split(",")
			.map((s) => s.trim())
			.filter(Boolean),
	);
}

export default function subagentsExtension(pi: ExtensionAPI, options: { warn?: (message: string) => void } = {}) {
	const warn = options.warn ?? console.warn;

	if (!hasAgentDefinitionFiles(process.cwd())) return;

	publishRunningSubagentCount(() => runningSubagents.size);
	// WARNING: must run before any session_start handler: one of them sends the reports held across a /reload.
	watchEscapeForSteers(pi);

	if (!childHelperOwnsSessionBash()) installDurableTurn(pi);
	const workReporting = registerOutstandingWorkReporting(pi);
	const cacheWarmingLifetime = new AbortController();
	renewParentExit();
	registerDelegatedCacheWarming(pi, cacheWarmingLifetime.signal, () => stopAfterCurrentSubagentBatch);

	const orchestrator = createOrchestratorController(pi, {
		environment: process.env,
		getRunningSubagentCount: () => runningSubagents.size,
	});

	loadKeybindings();
	installSettingsDefaults(pi);
	installPanelCollapse(pi, "agents");

	registerSwarmMode(pi, {
		environment: process.env,
		isOrchestratorMode: () => orchestrator.getSnapshot().currentMode,
		getRunningChildCount: () => outstandingWork.count,
		getRunningJobCount: runningJobCount,
		countEarlierChildren: () => countLiveChildRecords(topLevelTreeDirectory(), readProcessLivenessRows),
	});

	let latestContext: ExtensionContext | undefined;

	pi.on("session_start", (event, ctx) => {
		initializeSpawnWidthForSession();
		const spawnWidthError = getSpawnWidthConfigError();

		if (
			spawnWidthError !== undefined &&
			(!ctx.hasUI || !showSessionStartNotice(ctx, spawnWidthError, "warning", "spawn-width"))
		) {
			warn(`[pi-subagents] ${spawnWidthError}`);
		}

		noteJobLogSession(ctx.sessionManager.getSessionId(), jobRecordsDir(ctx.cwd));
		void workReporting.start(ctx);
		latestContext = ctx;
		resetSubagentBatchStopRequest();
		applySubagentLineage(ctx);
		attachWidgetContext(ctx);
		resumeParentDelivery(pi);

		if (event.reason === "reload" && ctx.hasUI && runningSubagents.size > 0) startWidgetRefresh();
		orchestrator.handleSessionStart(ctx, event.reason);
		adoptVerifiedRunsAtSessionStart(pi, ctx, warn);
		scheduleLeftoverWorktreeSweep(ctx, (message, level) =>
			showSessionStartNotice(ctx, message, level, "worktree-sweep"),
		);
		scheduleLeftoverJobSweep(ctx, (message, level) => {
			if (ctx.hasUI) showSessionStartNotice(ctx, message, level, "background-job-sweep");
			else warn(`[pi-subagents] ${message}`);
		});
		void scheduleOrphanSidecarSweep(ctx, (message, level) => {
			if (ctx.hasUI) showSessionStartNotice(ctx, message, level, "orphan-sidecar-sweep");
			else warn(`[pi-subagents] ${message}`);
		});
		scheduleHostedTerminalSweep();
	});

	const reportAgentListFailure = agentListFailureReporter(warn);

	// WARNING: the orchestrator must run first: it narrows the active tools that the roster's rules name.
	pi.on("before_agent_start", (event, ctx) => {
		const orchestratorResult = orchestrator.beforeAgentStart(event);
		let roster: string | undefined;

		// WARNING: a throw here would make Pi discard the whole result, the orchestrator's forced prompt included.
		try {
			roster = shouldRegister(SUBAGENT_TOOL_NAME) ? renderSessionRoster(pi, ctx) : undefined;
		} catch (error) {
			// WARNING: outside the Herdr app an earlier roster can name interactive agents this session must not offer.
			const keepsEarlierList = !ctx.hasUI || isHerdrAppSetup();
			reportAgentListFailure(ctx, error instanceof Error ? error.message : String(error), keepsEarlierList);
			roster = keepsEarlierList
				? agentListInTranscript(ctx.sessionManager.buildSessionProjection().messages)
				: undefined;
		}

		return applyPromptSections(
			event,
			{ [SUBAGENTS_SECTION]: roster, ...topLevelMessageRulesSection(process.env) },
			orchestratorResult?.systemPrompt,
		);
	});

	pi.on("input", () => {
		resetSubagentBatchStopRequest();

		return { action: "continue" as const };
	});

	pi.on("message_end", (event, ctx) => {
		classifyMixedBatchAtMessageEnd(event, ctx);
	});

	pi.on("tool_call", (event, ctx) => {
		const orchestratorResult = orchestrator.handleToolCall(event);

		if (orchestratorResult) return orchestratorResult;

		return classifySubagentToolCall(event, ctx);
	});

	pi.on("session_tree", (_event, ctx) => {
		orchestrator.handleSessionTree(ctx);
	});

	pi.on("turn_start", () => {
		resetSubagentBatchStopRequest();
	});

	pi.on("agent_end", () => {
		resetSubagentBatchStopRequest();
	});

	let parentExit: Promise<void> | undefined;
	let removeExitSignal: (() => void) | undefined;

	async function endParentSession(ctx: ExtensionContext) {
		// WARNING: synchronously first, or Pi's signal handler aborts a running wait before it ends as a parent exit.
		startParentExit();
		cacheWarmingLifetime.abort();
		await workReporting.stop();
		orchestrator.handleSessionShutdown(ctx);
		moduleAbortController.abort();
		widgetManager.reset();
		resetSubagentBatchStopRequest();
		closeBashMoves();
		wakeDurableTurn();
		await Promise.all([shutdownSubagentsForParentExit(), stopBackgroundJobsAtSessionEnd()]);
		await removeSessionJobLogsAtEnd(warn);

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

	// WARNING: Pi also emits session_shutdown for the coordinator-only turn stop, which must not kill the children it leaves running.
	pi.on("session_shutdown", async (event, ctx) => {
		traceSubagentLaunch("session.shutdown", {
			coordinatorOnlyTurnStop: stopAfterCurrentSubagentBatch,
			eventKeys: Object.keys(event),
			running: runningSubagents.size,
		});

		if (isCoordinatorOnlyTurnStop(event)) {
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

		releaseGroupedPlacement(ctx.sessionManager.getSessionId());
		const started = parentExit;
		parentExit = undefined;
		await (started ?? endParentSession(ctx));
	});

	const deniedTools = deniedToolNames();

	const shouldRegister = (name: string) => !deniedTools.has(name);

	registerSubagentCoreTools(pi, shouldRegister, {
		loadAgentDefaults: (agentName, ctx) => (agentName ? loadAgentDefaults(agentName, undefined, ctx) : null),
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
	});

	const getParentSession = () =>
		latestContext && {
			sessionId: latestContext.sessionManager.getSessionId(),
			sessionFile: latestContext.sessionManager.getSessionFile(),
			sessionTitle: latestContext.sessionManager.getSessionName(),
		};

	registerSubagentResumeTool(pi, shouldRegister, {
		getShellReadyDelayMs,
		isMuxAvailable,
		isHerdrAppSetup,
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

	const sessionBash = childHelperOwnsSessionBash() ? undefined : registerSessionBash(pi);

	if (sessionBash && shouldRegister(SUBAGENT_TOOL_NAME) && !childHelperOwnsExecCommand()) {
		registerBackgroundCommandTool(pi, shouldRegister, sessionBash);
	}

	registerSubagentMessageRenderers(pi, formatElapsed);
	registerBackgroundExitRenderer(pi);
	registerSubagentMessageToolRenderer(pi);

	registerSubagentsView(pi, {
		getShellReadyDelayMs,
		isMuxAvailable,
		isHerdrAppSetup,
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
	registerJobsView(pi);
}
