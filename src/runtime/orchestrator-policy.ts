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
export function currentToolsAreControllerRestricted(previousMode: boolean, currentTools: readonly string[]): boolean {
	return previousMode && currentTools.every((name) => ORCHESTRATOR_ALLOWED_TOOL_NAMES.has(name));
}

/** Restore branch tool policy without granting unavailable startup tools. */
export function chooseOrchestratorBaseline(
	persistedTools: readonly string[] | undefined,
	previousMode: boolean,
	currentTools: readonly string[],
	previousNormalTools: readonly string[],
	isFreshRuntime: boolean,
): string[] {
	if (persistedTools && sameOrchestratorTools(currentTools, persistedTools)) return [...persistedTools];

	// A fresh controller has no live reconfiguration history. Keep the
	// persisted baseline, but never restore tools absent from this startup.
	if (isFreshRuntime && persistedTools) return intersectOrchestratorTools(persistedTools, currentTools);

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
