import { Type } from "typebox";
import { Value } from "typebox/value";
import { ORCHESTRATOR_ALLOWED_TOOL_NAMES } from "../tools/tool-names.ts";

const NON_EMPTY_STRING_SCHEMA = Type.String({ minLength: 1 });

export function isNonEmpty(value: string | undefined): value is string {
	return Value.Check(NON_EMPTY_STRING_SCHEMA, value) && value.trim().length > 0;
}

export function isSubagentChildEnvironment(env: Readonly<Record<string, string | undefined>> = process.env) {
	return [
		"PI_SUBAGENT_AGENT",
		"PI_SUBAGENT_PARENT_SESSION",
		"PI_SUBAGENT_NAME",
		"PI_SUBAGENT_SESSION",
		"PI_SUBAGENT_SURFACE",
	].some((key) => isNonEmpty(env[key]));
}

export function normalizeOrchestratorTools(toolNames: readonly string[]) {
	return [...new Set(toolNames.filter((name) => Value.Check(NON_EMPTY_STRING_SCHEMA, name)))];
}

export function sameOrchestratorTools(left: readonly string[], right: readonly string[]) {
	return left.length === right.length && left.every((name, index) => name === right[index]);
}

function intersectOrchestratorTools(preferred: readonly string[], available: readonly string[]) {
	const availableTools = new Set(available);

	return preferred.filter((name) => availableTools.has(name));
}

export function filterOrchestratorTools(toolNames: readonly string[]) {
	return normalizeOrchestratorTools(toolNames).filter((name) => ORCHESTRATOR_ALLOWED_TOOL_NAMES.has(name));
}

function currentToolsAreControllerRestricted(previousMode: boolean, currentTools: readonly string[]) {
	return previousMode && currentTools.every((name) => ORCHESTRATOR_ALLOWED_TOOL_NAMES.has(name));
}

export interface OrchestratorBaselineInput {
	persisted: { enabled?: boolean; activeTools?: readonly string[] } | undefined;
	previousMode: boolean;
	currentTools: readonly string[];
	previousNormalTools: readonly string[];
	freshRuntime: boolean;
	registeredTools: readonly string[];
	sessionStartReason?: "startup" | "reload";
}

function chooseReloadBaseline(
	persisted: OrchestratorBaselineInput["persisted"],
	currentTools: readonly string[],
	registeredTools: readonly string[],
) {
	const persistedTools = persisted?.activeTools;

	if (persisted?.enabled === true && persistedTools) {
		return normalizeOrchestratorTools([
			...intersectOrchestratorTools(persistedTools, registeredTools),
			...currentTools,
		]);
	}

	return [...currentTools];
}

function baselineFromPersistedTools(
	persisted: OrchestratorBaselineInput["persisted"],
	currentTools: readonly string[],
	freshRuntime: boolean,
) {
	const persistedTools = persisted?.activeTools;

	if (!persistedTools) return undefined;

	if (sameOrchestratorTools(currentTools, persistedTools)) return [...persistedTools];

	if (!freshRuntime) return undefined;

	const savedWithModeOff = persisted?.enabled === false;

	return savedWithModeOff ? [...currentTools] : intersectOrchestratorTools(persistedTools, currentTools);
}

export function chooseOrchestratorBaseline(input: OrchestratorBaselineInput) {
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

	const fromPersisted = baselineFromPersistedTools(persisted, currentTools, freshRuntime);

	if (fromPersisted) return fromPersisted;

	if (currentToolsAreControllerRestricted(previousMode, currentTools)) {
		return [...(persistedTools ?? previousNormalTools ?? currentTools)];
	}

	return [...currentTools];
}

export function baselineAtPromptStart(modeEnabled: boolean, baseline: readonly string[], liveTools: readonly string[]) {
	return normalizeOrchestratorTools(modeEnabled ? [...baseline, ...liveTools] : liveTools);
}

export function branchStateNeedsPersist(
	persisted: { activeTools?: readonly string[]; enabled?: boolean } | undefined,
	baseline: readonly string[],
	enabled: boolean,
) {
	return (
		!persisted?.activeTools || !sameOrchestratorTools(persisted.activeTools, baseline) || persisted.enabled !== enabled
	);
}

export function normalToolsAfterFailedPersist(
	currentMode: boolean,
	normalActiveTools: readonly string[],
	currentTools: readonly string[],
) {
	return currentMode ? [...normalActiveTools] : [...currentTools];
}

export function resolveDesiredOrchestratorTools(
	enabled: boolean,
	previousMode: boolean,
	currentTools: readonly string[],
	baseline: readonly string[],
) {
	return enabled
		? currentToolsAreControllerRestricted(previousMode, currentTools)
			? filterOrchestratorTools(baseline)
			: filterOrchestratorTools(currentTools)
		: baseline;
}

export function orchestratorModeActiveTools(enabled: boolean, desiredTools: readonly string[]) {
	return enabled ? [...desiredTools] : [];
}

export function deriveNormalToolsOnDisable(
	currentTools: readonly string[],
	normalActiveTools: readonly string[],
	modeActiveTools: readonly string[],
) {
	const liveTools = normalizeOrchestratorTools(currentTools);
	const expected = modeActiveTools.length > 0 ? modeActiveTools : filterOrchestratorTools(normalActiveTools);

	const missingAllowed = new Set(expected.filter((name) => !liveTools.includes(name)));

	const next = normalActiveTools.filter((name) => !missingAllowed.has(name));

	for (const name of liveTools) {
		if (!next.includes(name)) next.push(name);
	}

	return next;
}
