import { ORCHESTRATOR_ALLOWED_TOOL_NAMES } from "../tools/tool-names.ts";

export function sameOrchestratorTools(left: readonly string[], right: readonly string[]) {
	return left.length === right.length && left.every((name, index) => name === right[index]);
}

function intersectOrchestratorTools(preferred: readonly string[], available: readonly string[]) {
	const availableTools = new Set(available);

	return preferred.filter((name) => availableTools.has(name));
}

export function filterOrchestratorTools(toolNames: readonly string[]) {
	return toolNames.filter((name) => ORCHESTRATOR_ALLOWED_TOOL_NAMES.has(name));
}

function currentToolsAreControllerRestricted(previousMode: boolean, currentTools: readonly string[]) {
	return previousMode && currentTools.every((name) => ORCHESTRATOR_ALLOWED_TOOL_NAMES.has(name));
}

interface PersistedState {
	enabled: boolean;
	activeTools?: readonly string[];
}

interface OrchestratorBaselineInput {
	persisted: PersistedState | undefined;
	previousMode: boolean;
	currentTools: readonly string[];
	previousNormalTools: readonly string[];
	freshRuntime: boolean;
	registeredTools: readonly string[];
	sessionStartReason?: "startup" | "reload";
}

function chooseReloadBaseline(
	persisted: PersistedState | undefined,
	currentTools: readonly string[],
	registeredTools: readonly string[],
) {
	if (!persisted?.enabled || !persisted.activeTools) return currentTools;

	return [...new Set([...intersectOrchestratorTools(persisted.activeTools, registeredTools), ...currentTools])];
}

function baselineFromPersistedTools(
	persisted: PersistedState | undefined,
	currentTools: readonly string[],
	freshRuntime: boolean,
) {
	if (!persisted?.activeTools) return undefined;

	if (sameOrchestratorTools(currentTools, persisted.activeTools)) return currentTools;

	if (!freshRuntime) return undefined;

	return persisted.enabled ? intersectOrchestratorTools(persisted.activeTools, currentTools) : currentTools;
}

export function chooseOrchestratorBaseline(input: OrchestratorBaselineInput) {
	const { persisted, currentTools, freshRuntime } = input;

	if (freshRuntime && input.sessionStartReason === "reload") {
		return chooseReloadBaseline(persisted, currentTools, input.registeredTools);
	}

	const fromPersisted = baselineFromPersistedTools(persisted, currentTools, freshRuntime);

	if (fromPersisted) return fromPersisted;

	return currentToolsAreControllerRestricted(input.previousMode, currentTools)
		? (persisted?.activeTools ?? input.previousNormalTools)
		: currentTools;
}

export function baselineAtPromptStart(modeEnabled: boolean, baseline: readonly string[], liveTools: readonly string[]) {
	return modeEnabled ? [...new Set([...baseline, ...liveTools])] : liveTools;
}

export function branchStateNeedsPersist(
	persisted: PersistedState | undefined,
	baseline: readonly string[],
	enabled: boolean,
) {
	return (
		!persisted?.activeTools || !sameOrchestratorTools(persisted.activeTools, baseline) || persisted.enabled !== enabled
	);
}

export function resolveDesiredOrchestratorTools(
	enabled: boolean,
	previousMode: boolean,
	currentTools: readonly string[],
	baseline: readonly string[],
) {
	if (!enabled) return baseline;

	return filterOrchestratorTools(
		currentToolsAreControllerRestricted(previousMode, currentTools) ? baseline : currentTools,
	);
}

export function deriveNormalToolsOnDisable(
	liveTools: readonly string[],
	normalActiveTools: readonly string[],
	modeActiveTools: readonly string[],
) {
	const expected = modeActiveTools.length > 0 ? modeActiveTools : filterOrchestratorTools(normalActiveTools);
	const switchedOff = new Set(expected.filter((name) => !liveTools.includes(name)));

	return [...new Set([...normalActiveTools.filter((name) => !switchedOff.has(name)), ...liveTools])];
}
