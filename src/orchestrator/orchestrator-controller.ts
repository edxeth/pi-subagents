import type {
	BeforeAgentStartEvent,
	ExtensionAPI,
	ExtensionContext,
	ToolCallEvent,
	ToolCallEventResult,
	SessionStartEvent,
} from "@earendil-works/pi-coding-agent";
import { getAgentDir } from "@earendil-works/pi-coding-agent";
import { appendOrchestratorSessionState, readOrchestratorSessionState } from "./orchestrator-state.ts";
import { loadOrchestratorDefaults, type OrchestratorDefaults, saveOrchestratorDefault } from "./orchestrator-config.ts";
import { blockedMessage, type OrchestratorBlockedReason } from "./orchestrator-guard.ts";
import {
	baselineAtPromptStart,
	branchStateNeedsPersist,
	chooseOrchestratorBaseline,
	deriveNormalToolsOnDisable,
	filterOrchestratorTools,
	resolveDesiredOrchestratorTools,
	sameOrchestratorTools,
} from "./orchestrator-policy.ts";
import { isSubagentChildEnvironment } from "../launch-contract/child-launch-env.ts";
import { ORCHESTRATOR_BASE_PROMPT } from "./orchestrator-prompt.ts";
import { runningSubagents } from "../child-run/state.ts";

export interface OrchestratorContext {
	sessionManager: Pick<ExtensionContext["sessionManager"], "getBranch">;
	isIdle(): boolean;
	hasPendingMessages(): boolean;
	ui: Pick<ExtensionContext["ui"], "notify">;
}

export type OrchestratorRuntimeAPI = Pick<
	ExtensionAPI,
	"appendEntry" | "getActiveTools" | "getAllTools" | "setActiveTools"
>;

export interface OrchestratorSnapshot {
	currentMode: boolean;
	savedGlobalDefault: boolean;
	effectiveGlobalDefault: boolean;
	effectiveGlobalDefaultSource: OrchestratorDefaults["source"];
	normalActiveTools: readonly string[];
	runningSubagents: number;
	parentIdle: boolean;
	blockedReason: OrchestratorBlockedReason | null;
	isChildSession: boolean;
	globalConfigError?: string;
	persistenceError?: string;
}

type OrchestratorOperationResult = { ok: true; error?: undefined } | { ok: false; error: string };

export interface OrchestratorControllerOptions {
	agentDir?: string;
	environment?: Readonly<Record<string, string | undefined>>;
}

export interface OrchestratorController {
	isEnabled(): boolean;
	getSnapshot(ctx: OrchestratorContext): OrchestratorSnapshot;
	setMode(enabled: boolean, ctx: OrchestratorContext): OrchestratorOperationResult;
	saveGlobalDefault(enabled: boolean, ctx: OrchestratorContext): OrchestratorOperationResult;
	handleSessionStart(ctx: OrchestratorContext, reason: SessionStartEvent["reason"]): void;
	handleSessionTree(ctx: OrchestratorContext): void;
	handleSessionShutdown(): void;
	beforeAgentStart(event: Pick<BeforeAgentStartEvent, "systemPromptOptions">): { systemPrompt: string } | undefined;
	handleToolCall(event: Pick<ToolCallEvent, "toolName">): ToolCallEventResult | undefined;
}

interface ModeState {
	enabled: boolean;
	normalTools: readonly string[];
	modeTools: readonly string[];
}

function errorMessage(cause: unknown) {
	return cause instanceof Error ? cause.message : String(cause);
}

function notifyError(ctx: OrchestratorContext, message: string) {
	ctx.ui.notify(`[pi-subagents] ${message}`, "error");
}

export function createOrchestratorController(api: OrchestratorRuntimeAPI, options: OrchestratorControllerOptions = {}) {
	const environment = options.environment ?? process.env;

	return isSubagentChildEnvironment(environment)
		? CHILD_SESSION_CONTROLLER
		: createParentSessionController(api, options.agentDir ?? getAgentDir(), environment);
}

function childSessionSnapshot() {
	return {
		currentMode: false,
		savedGlobalDefault: false,
		effectiveGlobalDefault: false,
		effectiveGlobalDefaultSource: "file",
		normalActiveTools: [],
		runningSubagents: runningSubagents.size,
		parentIdle: false,
		blockedReason: "child-session",
		isChildSession: true,
	} satisfies OrchestratorSnapshot;
}

function refuseInChildSession() {
	return { ok: false, error: blockedMessage("child-session") } satisfies OrchestratorOperationResult;
}

const CHILD_SESSION_CONTROLLER: OrchestratorController = {
	isEnabled: () => false,
	getSnapshot: childSessionSnapshot,
	setMode: refuseInChildSession,
	saveGlobalDefault: refuseInChildSession,
	handleSessionStart() {},
	handleSessionTree() {},
	handleSessionShutdown() {},
	beforeAgentStart: () => undefined,
	handleToolCall: () => undefined,
};

function createParentSessionController(
	api: OrchestratorRuntimeAPI,
	agentDir: string,
	environment: Readonly<Record<string, string | undefined>>,
) {
	let defaults: OrchestratorDefaults = loadOrchestratorDefaults(agentDir, environment);
	let mode: ModeState = { enabled: false, normalTools: [], modeTools: [] };
	let started = false;
	let baselineDirty = false;
	let persistenceError: string | undefined;

	function persistSessionState(enabled: boolean, normalTools: readonly string[]) {
		try {
			appendOrchestratorSessionState(
				{ appendCustomEntry: (customType, data) => api.appendEntry(customType, data) },
				enabled,
				normalTools,
			);
			persistenceError = undefined;
		} catch (error) {
			persistenceError = errorMessage(error);
		}

		return persistenceError;
	}

	function persistOrNotify(ctx: OrchestratorContext, enabled: boolean, normalTools: readonly string[]) {
		const error = persistSessionState(enabled, normalTools);

		if (error !== undefined) notifyError(ctx, `Could not persist orchestrator session state: ${error}`);

		return error;
	}

	function applyMode(enabled: boolean, normalTools: readonly string[], activeTools: readonly string[]) {
		api.setActiveTools([...activeTools]);
		mode = { enabled, normalTools, modeTools: enabled ? activeTools : [] };
		baselineDirty = false;
	}

	function trackNormalTools(normalTools: readonly string[]) {
		if (sameOrchestratorTools(normalTools, mode.normalTools)) return;
		mode = { ...mode, normalTools };
		baselineDirty = true;
	}

	function getBlockedReason(ctx: OrchestratorContext) {
		let reason: OrchestratorBlockedReason | null = null;

		if (!started) reason = "context-unavailable";
		else if (runningSubagents.size > 0) reason = "running-subagents";
		else if (!ctx.isIdle()) reason = "parent-busy";
		else if (ctx.hasPendingMessages()) reason = "pending-messages";

		return reason;
	}

	function applyBranchState(ctx: OrchestratorContext, sessionStartReason?: "startup" | "reload") {
		const persisted = readOrchestratorSessionState(ctx.sessionManager.getBranch());
		const liveTools = api.getActiveTools();

		const normalTools = chooseOrchestratorBaseline({
			persisted,
			previousMode: mode.enabled,
			currentTools: liveTools,
			previousNormalTools: mode.normalTools,
			freshRuntime: !started,
			registeredTools: api.getAllTools().map((tool) => tool.name),
			sessionStartReason,
		});

		const enabled = persisted?.enabled ?? defaults.effective;

		if (
			branchStateNeedsPersist(persisted, normalTools, enabled) &&
			persistOrNotify(ctx, enabled, normalTools) !== undefined
		) {
			if (!mode.enabled) mode = { ...mode, normalTools: liveTools };

			return;
		}

		applyMode(enabled, normalTools, resolveDesiredOrchestratorTools(enabled, mode.enabled, liveTools, normalTools));
	}

	const controller: OrchestratorController = {
		isEnabled: () => mode.enabled,
		getSnapshot(ctx) {
			return {
				currentMode: mode.enabled,
				savedGlobalDefault: defaults.saved,
				effectiveGlobalDefault: defaults.effective,
				effectiveGlobalDefaultSource: defaults.source,
				normalActiveTools: mode.normalTools,
				runningSubagents: runningSubagents.size,
				parentIdle: ctx.isIdle(),
				blockedReason: getBlockedReason(ctx),
				isChildSession: false,
				globalConfigError: defaults.fileError ?? defaults.environmentError,
				persistenceError,
			};
		},
		setMode(enabled, ctx) {
			const blockedReason = getBlockedReason(ctx);

			if (blockedReason) return { ok: false, error: blockedMessage(blockedReason) };

			if (enabled === mode.enabled) return { ok: true };
			const liveTools = api.getActiveTools();

			const normalTools = enabled ? liveTools : deriveNormalToolsOnDisable(liveTools, mode.normalTools, mode.modeTools);

			const persistError = persistOrNotify(ctx, enabled, normalTools);

			if (persistError !== undefined) return { ok: false, error: persistError };

			try {
				applyMode(enabled, normalTools, enabled ? filterOrchestratorTools(liveTools) : normalTools);

				return { ok: true };
			} catch (error) {
				persistSessionState(mode.enabled, mode.normalTools);
				persistenceError = errorMessage(error);

				return { ok: false, error: persistenceError };
			}
		},
		saveGlobalDefault(enabled, ctx) {
			const result = saveOrchestratorDefault(enabled, agentDir);

			if (!result.ok) {
				persistenceError = result.error;
				notifyError(ctx, result.error);

				return { ok: false, error: result.error };
			}

			defaults = loadOrchestratorDefaults(agentDir, environment);
			persistenceError = undefined;

			return { ok: true };
		},
		handleSessionStart(ctx, reason) {
			defaults = loadOrchestratorDefaults(agentDir, environment);

			try {
				applyBranchState(ctx, reason === "reload" ? "reload" : "startup");
			} catch (error) {
				persistenceError = errorMessage(error);
				mode = { enabled: false, normalTools: api.getActiveTools(), modeTools: [] };
			}

			started = true;

			// WARNING: README (orchestrator mode): only a bad PI_ORCHESTRATOR_MODE is said; a bad orchestratorDefault in pi-subagents.json falls back to off without a notice, like every other setting in that file.
			if (defaults.environmentError !== undefined) notifyError(ctx, defaults.environmentError);
		},
		handleSessionTree(ctx) {
			try {
				applyBranchState(ctx);
			} catch (error) {
				persistenceError = errorMessage(error);
			}
		},
		handleSessionShutdown() {
			if (!started) return;

			if (!mode.enabled) trackNormalTools(api.getActiveTools());

			if (baselineDirty && persistSessionState(mode.enabled, mode.normalTools) === undefined) baselineDirty = false;
		},
		beforeAgentStart(event) {
			const liveTools = api.getActiveTools();
			trackNormalTools(baselineAtPromptStart(mode.enabled, mode.normalTools, liveTools));

			if (!mode.enabled) return undefined;
			const modeTools = filterOrchestratorTools(liveTools);

			if (!sameOrchestratorTools(liveTools, modeTools)) api.setActiveTools(modeTools);
			mode = { ...mode, modeTools };
			const appendPrompt = event.systemPromptOptions.appendSystemPrompt;

			return {
				systemPrompt: appendPrompt?.trim()
					? `${ORCHESTRATOR_BASE_PROMPT}\n\n${appendPrompt}`
					: ORCHESTRATOR_BASE_PROMPT,
			};
		},
		handleToolCall(event) {
			if (!mode.enabled || filterOrchestratorTools([event.toolName]).length > 0) return undefined;

			return {
				block: true,
				reason: "Orchestrator mode only permits delegation and orchestrator-control tools.",
			};
		},
	};

	return controller;
}
