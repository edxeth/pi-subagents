import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { hasAgentDefinitionFiles } from "./agents/definitions.ts";
import { SUBAGENTS_SECTION } from "./agents/roster-section.ts";
import { registerAlertRenderer } from "./alerts/alert-renderer.ts";
import { installAttentionAlerts } from "./alerts/attention-alerts.ts";
import { createSessionRoster } from "./roster/session-roster.ts";
import { registerDelegatedCacheWarming } from "./cache-warming/cache-warming-provider.ts";
import { applyPromptSections } from "./session/prompt-sections.ts";
import { CHILD_RUN_RUNTIME } from "./launch/child-run-runtime.ts";
import {
	isCoordinatorOnlyTurnStop,
	isSubagentBatchStopRequested,
	resetSubagentBatchStopRequest,
} from "./child-run/coordinator-turn-stop.ts";
import { installDurableTurn, wakeDurableTurn } from "./child-run/durable-turn.ts";
import { onExitSignal } from "./process/exit-signals.ts";
import { publishRunningSubagentCount } from "./child-run/nested-lifecycle.ts";
import { outstandingWorkCount } from "./child-run/outstanding-work.ts";
import { keepSubagentsAcrossReload, shutdownSubagentsForParentExit } from "./child-run/shutdown.ts";
import {
	moduleAbortController,
	renewParentExit,
	runningSubagents,
	startParentExit,
	widgetManager,
} from "./child-run/state.ts";
import { stopRunningSubagent } from "./child-run/stop-running.ts";
import { jobRecordsDir } from "./jobs/background-job-records.ts";
import { scheduleLeftoverJobSweep } from "./jobs/background-job-leftover-sweep.ts";
import { stopBackgroundJobsAtSessionEnd } from "./jobs/background-jobs-session-end.ts";
import { runningJobCount } from "./jobs/background-jobs.ts";
import { registerBackgroundCommandTool } from "./jobs/command/background-command.ts";
import { registerBackgroundExitRenderer } from "./jobs/command/background-exit-render.ts";
import { childHelperOwnsSessionBash } from "./jobs/command/child-exec-command-owner.ts";
import { registerSessionBash } from "./jobs/command/session-bash.ts";
import { removeSessionJobLogsAtEnd } from "./jobs/log/background-job-log-retention.ts";
import { noteJobLogSession } from "./jobs/log/job-log-folders.ts";
import { registerJobsView } from "./jobs/overlay/jobs-view.ts";
import { KEYBINDING_DEFAULTS, loadKeybindings } from "./keybindings/extension-keybindings.ts";
import { launchedDeniedTools } from "./launch-contract/child-launch-env.ts";
import { loadLaunchAgentDefaults } from "./launch/prep.ts";
import { getShellReadyDelayMs } from "./launch/process/shell-ready-delay.ts";
import { traceSubagentLaunch } from "./trace.ts";
import { launchBackgroundSubagent, launchSubagent } from "./launch/process/tracked-launch.ts";
import { getSpawnWidthConfigError, initializeSpawnWidthForSession } from "./child-run/spawn-width.ts";
import { classifyMixedBatchAtMessageEnd, classifySubagentToolCall } from "./subagent-tool/batch-classifier.ts";
import { registerSubagentCoreTools, type SubagentToolRuntime } from "./subagent-tool/subagent-tools.ts";
import type { OverlayRuntime } from "./manager/subagents-overlay.ts";
import { registerSubagentsView } from "./manager/subagents-view.ts";
import { resumeParentDelivery } from "./messaging/parent-delivery.ts";
import { watchEscapeForSteers } from "./messaging/steer-survives-escape.ts";
import { registerSubagentMessageRenderers } from "./messaging/tool/message-renderers.ts";
import { topLevelMessageRulesSection } from "./messaging/tool/message-rules-section.ts";
import { registerParentMessaging } from "./messaging/tool/parent-messaging.ts";
import { registerSubagentMessageToolRenderer } from "./messaging/tool/subagent-message-render.ts";
import { topLevelTreeDirectory } from "./messaging/tree/tree-identity.ts";
import { countLiveChildRecords } from "./messaging/tree/tree-members.ts";
import { scheduleHostedTerminalSweep } from "./mux/herdr-core-cleanup.ts";
import { registerOutstandingWorkReporting } from "./child-run/work-reporting.ts";
import { isHerdrAppSetup, isMuxAvailable, releaseGroupedPlacement } from "./mux.ts";
import { runningMemberStates } from "./observe/running-member-states.ts";
import { registerSubagentStatusTool } from "./observe/subagent-status-tool.ts";
import { createOrchestratorController } from "./orchestrator/orchestrator-controller.ts";
import { installPanelCollapse, PANEL_DEFAULTS } from "./panel/panel-collapse.ts";
import { PANEL_KEYS } from "./panel/widget-slot.ts";
import { readProcessLivenessRows } from "./process/process-table.ts";
import { registerSubagentResumeTool, type ResumeToolRuntime } from "./resume/resume-tool.ts";
import { scheduleOrphanSidecarSweep } from "./session/orphan-sidecar-sweep.ts";
import { recordParentSession } from "./session/session-lineage.ts";
import { showSessionNotice, sweepNotifier, type Warn, warnOperator } from "./session/session-notice.ts";
import { installSettingsDefaults } from "./settings/settings-defaults.ts";
import { registerSwarmMode } from "./swarm/swarm-mode.ts";
import { SUBAGENT_TOOL_NAME } from "./tools/tool-names.ts";
import { adoptVerifiedRunsAtSessionStart } from "./vf/run/adopt.ts";
import { scheduleLeftoverWorktreeSweep } from "./worktree/lifecycle/worktree-leftover-sweep.ts";

function clearAgentsPanel(ctx: ExtensionContext) {
	if (ctx.hasUI) ctx.ui.setWidget(PANEL_KEYS.agents, undefined);
}

export default function subagentsExtension(pi: ExtensionAPI, options: { warn?: Warn } = {}) {
	const warn = options.warn ?? console.warn;

	if (!hasAgentDefinitionFiles(process.cwd())) return;

	publishRunningSubagentCount(() => runningSubagents.size);
	// WARNING: must run before any session_start handler: one of them sends the reports held across a /reload.
	watchEscapeForSteers(pi);

	if (!childHelperOwnsSessionBash()) installDurableTurn(pi);
	const workReporting = registerOutstandingWorkReporting(pi);
	const cacheWarmingLifetime = new AbortController();
	renewParentExit();
	registerDelegatedCacheWarming(pi, cacheWarmingLifetime.signal, isSubagentBatchStopRequested);

	const orchestrator = createOrchestratorController(pi);

	loadKeybindings();
	installSettingsDefaults(pi, [KEYBINDING_DEFAULTS, PANEL_DEFAULTS]);
	installPanelCollapse(pi, "agents");

	registerSwarmMode(pi, {
		isOrchestratorMode: () => orchestrator.isEnabled(),
		getRunningChildCount: outstandingWorkCount,
		getRunningJobCount: runningJobCount,
		countEarlierChildren: () => countLiveChildRecords(topLevelTreeDirectory(), readProcessLivenessRows),
	});

	let latestContext: ExtensionContext | undefined;

	pi.on("session_start", (event, ctx) => {
		initializeSpawnWidthForSession();
		const spawnWidthError = getSpawnWidthConfigError();

		if (spawnWidthError !== undefined) warnOperator(ctx, warn, spawnWidthError, "spawn-width");

		noteJobLogSession(ctx.sessionManager.getSessionId(), jobRecordsDir(ctx.cwd));
		void workReporting.start(ctx);
		latestContext = ctx;
		resetSubagentBatchStopRequest();
		recordParentSession(ctx.sessionManager);
		widgetManager.attachContext(ctx);
		resumeParentDelivery(pi);

		if (event.reason === "reload" && ctx.hasUI && runningSubagents.size > 0) widgetManager.update();
		orchestrator.handleSessionStart(ctx, event.reason);
		adoptVerifiedRunsAtSessionStart(pi, ctx, warn);
		scheduleLeftoverWorktreeSweep(ctx, (message, level) => showSessionNotice(ctx, message, level, "worktree-sweep"));
		scheduleLeftoverJobSweep(ctx, sweepNotifier(ctx, warn, "background-job-sweep"));
		void scheduleOrphanSidecarSweep(ctx, sweepNotifier(ctx, warn, "orphan-sidecar-sweep"));
		scheduleHostedTerminalSweep();
	});

	const deniedTools = new Set(launchedDeniedTools());

	const shouldRegister = (name: string) => !deniedTools.has(name);

	const sessionRoster = createSessionRoster(pi, warn);

	// WARNING: the orchestrator must run first: it narrows the active tools that the roster's rules name.
	pi.on("before_agent_start", (event, ctx) => {
		const orchestratorResult = orchestrator.beforeAgentStart(event);
		const roster = shouldRegister(SUBAGENT_TOOL_NAME) ? sessionRoster(ctx) : undefined;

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

		classifySubagentToolCall(event, ctx);

		return {};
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

	async function stopSessionWork(releaseChildren: () => Promise<void> | void) {
		cacheWarmingLifetime.abort();
		await workReporting.stop();
		orchestrator.handleSessionShutdown();
		// WARNING: no await between the abort and releaseChildren: a watch that the abort ends would report before its child is released.
		moduleAbortController.abort();
		resetSubagentBatchStopRequest();
		await releaseChildren();
	}

	async function endParentSession(ctx: ExtensionContext) {
		// WARNING: synchronously first, or Pi's signal handler aborts a running wait before it ends as a parent exit.
		startParentExit();
		await stopSessionWork(async () => {
			widgetManager.reset();
			wakeDurableTurn();
			await Promise.all([shutdownSubagentsForParentExit(), stopBackgroundJobsAtSessionEnd()]);
		});
		await removeSessionJobLogsAtEnd(warn);
		clearAgentsPanel(ctx);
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
			coordinatorOnlyTurnStop: isSubagentBatchStopRequested(),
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
			await stopSessionWork(() => keepSubagentsAcrossReload(pi));
			clearAgentsPanel(ctx);

			return;
		}

		releaseGroupedPlacement(ctx.sessionManager.getSessionId());
		const started = parentExit;
		parentExit = undefined;
		await (started ?? endParentSession(ctx));
	});

	const runtime: SubagentToolRuntime & ResumeToolRuntime & OverlayRuntime = {
		...CHILD_RUN_RUNTIME,
		pi,
		orchestrator,
		runningSubagents,
		launchBackgroundSubagent,
		launchSubagent,
		stopRunningSubagent,
		isMuxAvailable,
		isHerdrAppSetup,
		getShellReadyDelayMs,
		loadAgentDefaults: (agentName, ctx) => loadLaunchAgentDefaults(agentName, undefined, ctx),
		getContextWindow: (modelRef) => widgetManager.resolveModelContextWindow(modelRef),
		getParentSession: () =>
			latestContext && {
				sessionId: latestContext.sessionManager.getSessionId(),
				sessionFile: latestContext.sessionManager.getSessionFile(),
				sessionTitle: latestContext.sessionManager.getSessionName(),
			},
		modelRegistry: {
			getAvailable: () => latestContext?.modelRegistry.getAvailable() ?? [],
		},
	};

	registerSubagentCoreTools(pi, shouldRegister, runtime);
	registerSubagentResumeTool(pi, shouldRegister, runtime);
	registerParentMessaging(pi, shouldRegister);

	// WARNING: only with the status tool, which installs the task scope: the alert budgets are counted per task.
	if (registerSubagentStatusTool(pi, shouldRegister)) installAttentionAlerts(pi);

	const sessionBash = childHelperOwnsSessionBash() ? undefined : registerSessionBash(pi);

	if (sessionBash && shouldRegister(SUBAGENT_TOOL_NAME)) {
		registerBackgroundCommandTool(pi, shouldRegister, sessionBash);
	}

	registerSubagentMessageRenderers(pi);
	registerAlertRenderer(pi);
	registerBackgroundExitRenderer(pi);
	registerSubagentMessageToolRenderer(pi);

	registerSubagentsView(pi, runtime);
	registerJobsView(pi, runningMemberStates);
}
