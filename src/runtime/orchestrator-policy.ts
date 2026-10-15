import { Type } from "typebox";
import { Value } from "typebox/value";
import { ORCHESTRATOR_ALLOWED_TOOL_NAMES } from "../tools/tool-names.ts";

const NON_EMPTY_STRING_SCHEMA = Type.String({ minLength: 1 });

/** True for a string with visible content. Absent and blank values are not content. */
export function isNonEmpty(value: string | undefined): value is string {
	return Value.Check(NON_EMPTY_STRING_SCHEMA, value) && value.trim().length > 0;
}

/** Identify child launches from the environment values injected at launch time. */
export function isSubagentChildEnvironment(env: Readonly<Record<string, string | undefined>> = process.env): boolean {
	return [
		"PI_SUBAGENT_AGENT",
		"PI_SUBAGENT_PARENT_SESSION",
		"PI_SUBAGENT_NAME",
		"PI_SUBAGENT_SESSION",
		"PI_SUBAGENT_SURFACE",
	].some((key) => isNonEmpty(env[key]));
}

/** Normalize active-tool snapshots before comparing or persisting them. */
export function normalizeOrchestratorTools(toolNames: readonly string[]): string[] {
	return [...new Set(toolNames.filter((name) => Value.Check(NON_EMPTY_STRING_SCHEMA, name)))];
}

/** Compare normalized tool snapshots in their registered order. */
export function sameOrchestratorTools(left: readonly string[], right: readonly string[]): boolean {
	return left.length === right.length && left.every((name, index) => name === right[index]);
}

/** Restrict a saved baseline to tools available in the new runtime. */
function intersectOrchestratorTools(preferred: readonly string[], available: readonly string[]): string[] {
	const availableTools = new Set(available);

	return preferred.filter((name) => availableTools.has(name));
}

/** Keep only tools allowed for orchestration. */
export function filterOrchestratorTools(toolNames: readonly string[]): string[] {
	return normalizeOrchestratorTools(toolNames).filter((name) => ORCHESTRATOR_ALLOWED_TOOL_NAMES.has(name));
}

/** Identify a live tool set restricted by the prior orchestrator mode. */
function currentToolsAreControllerRestricted(previousMode: boolean, currentTools: readonly string[]): boolean {
	return previousMode && currentTools.every((name) => ORCHESTRATOR_ALLOWED_TOOL_NAMES.has(name));
}

/** What a branch start knows when it restores the normal tool baseline. */
export interface OrchestratorBaselineInput {
	/** The branch's persisted mode and normal tools, when the branch has a record. */
	persisted: { enabled?: boolean; activeTools?: readonly string[] } | undefined;
	/** The mode this controller applied before the branch start. */
	previousMode: boolean;
	/** The tools active now. */
	currentTools: readonly string[];
	/** The normal baseline this controller held before the branch start. */
	previousNormalTools: readonly string[];
	/** This controller has not applied a branch yet: process start, `/reload`, or a session switch. */
	freshRuntime: boolean;
	/** Every tool Pi registered in this runtime, active or not. */
	registeredTools: readonly string[];
	/** Fresh session starts distinguish reload from the user's startup selection. */
	sessionStartReason?: "startup" | "reload";
}

/**
 * During `/reload`, Pi restores the active built-ins but reactivates
 * default-active extension tools. The persisted baseline recovers normal
 * tools hidden by orchestrator mode; current tools add the extensions Pi
 * activated again. Registration alone is not enough to restore a tool.
 */
function chooseReloadBaseline(
	persisted: OrchestratorBaselineInput["persisted"],
	currentTools: readonly string[],
	registeredTools: readonly string[],
): string[] {
	const persistedTools = persisted?.activeTools;

	if (persisted?.enabled === true && persistedTools) {
		return normalizeOrchestratorTools([
			...intersectOrchestratorTools(persistedTools, registeredTools),
			...currentTools,
		]);
	}

	return [...currentTools];
}

/**
 * The baseline a persisted tool record dictates, or undefined when it decides
 * nothing: no record, or a record the live tools have drifted from outside a
 * fresh start.
 */
function baselineFromPersistedTools(
	persistedTools: readonly string[] | undefined,
	currentTools: readonly string[],
	freshRuntime: boolean,
): string[] | undefined {
	if (!persistedTools) return undefined;

	if (sameOrchestratorTools(currentTools, persistedTools)) return [...persistedTools];

	// On a fresh non-reload start, the live active set is the user's selected
	// set. Do not restore registered tools that the startup options disabled.
	return freshRuntime ? intersectOrchestratorTools(persistedTools, currentTools) : undefined;
}

/** Restore branch tool policy without granting unavailable startup tools. */
export function chooseOrchestratorBaseline(input: OrchestratorBaselineInput): string[] {
	const {
		persisted,
		previousMode,
		currentTools,
		previousNormalTools,
		freshRuntime,
		registeredTools,
		sessionStartReason,
	} = input;

	const persistedTools = persisted?.activeTools;

	if (freshRuntime && sessionStartReason === "reload") {
		return chooseReloadBaseline(persisted, currentTools, registeredTools);
	}

	const fromPersisted = baselineFromPersistedTools(persistedTools, currentTools, freshRuntime);

	if (fromPersisted) return fromPersisted;

	if (currentToolsAreControllerRestricted(previousMode, currentTools)) {
		return [...(persistedTools ?? previousNormalTools ?? currentTools)];
	}

	return [...currentTools];
}

/**
 * The normal tool baseline when a prompt starts. With the mode off it is the
 * live tool set. With the mode on, tools that became active meanwhile widen
 * the baseline but do not replace it: extensions activate tools on their own
 * (the MCP extension activates codemode or tool_search when its servers need
 * them), and replacing the baseline would make leaving the mode drop the
 * tools the mode had restricted.
 */
export function baselineAtPromptStart(
	modeEnabled: boolean,
	baseline: readonly string[],
	liveTools: readonly string[],
): string[] {
	return normalizeOrchestratorTools(modeEnabled ? [...baseline, ...liveTools] : liveTools);
}

/** Restore normal tools while respecting visible live tool changes. */
/** True when a branch start must rewrite persisted orchestrator state: the
 * branch recorded no tools, or its recorded baseline/enabled flag no longer
 * matches what this controller resolved. */
export function branchStateNeedsPersist(
	persisted: { activeTools?: readonly string[]; enabled?: boolean } | undefined,
	baseline: readonly string[],
	enabled: boolean,
): boolean {
	return (
		!persisted?.activeTools || !sameOrchestratorTools(persisted.activeTools, baseline) || persisted.enabled !== enabled
	);
}

/** The normal set a failed persist keeps: unchanged while a mode is active,
 * otherwise the controller-restricted current tools. */
export function normalToolsAfterFailedPersist(
	currentMode: boolean,
	normalActiveTools: readonly string[],
	currentTools: readonly string[],
): string[] {
	return currentMode ? [...normalActiveTools] : [...currentTools];
}

/** Controller mode restricts tools; leaving it restores the normal baseline. */
export function resolveDesiredOrchestratorTools(
	enabled: boolean,
	previousMode: boolean,
	currentTools: readonly string[],
	baseline: readonly string[],
): readonly string[] {
	return enabled
		? currentToolsAreControllerRestricted(previousMode, currentTools)
			? filterOrchestratorTools(baseline)
			: filterOrchestratorTools(currentTools)
		: baseline;
}

/** The mode-scoped active-tool mirror for the applied mode. */
export function orchestratorModeActiveTools(enabled: boolean, desiredTools: readonly string[]): string[] {
	return enabled ? [...desiredTools] : [];
}

export function deriveNormalToolsOnDisable(
	currentTools: readonly string[],
	normalActiveTools: readonly string[],
	modeActiveTools: readonly string[],
): string[] {
	const liveTools = normalizeOrchestratorTools(currentTools);
	const expected = modeActiveTools.length > 0 ? modeActiveTools : filterOrchestratorTools(normalActiveTools);

	const missingAllowed = new Set(expected.filter((name) => !liveTools.includes(name)));

	const next = normalActiveTools.filter((name) => !missingAllowed.has(name));

	for (const name of liveTools) {
		if (!next.includes(name)) next.push(name);
	}

	return next;
}
