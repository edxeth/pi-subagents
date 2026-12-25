import { SPAWNING_TOOL_NAMES } from "../tools/tool-names.ts";
import type { AgentDefaults } from "../agents/definitions.ts";
import { parseSpawnEnv, type SpawnGrant } from "../launch-contract/child-launch-env.ts";
import { resolveSpawnWidth } from "../child-run/spawn-width.ts";

export interface SpawnPolicyInput {
	callerAgent: string | null;
	targetAgent: string;
	callerBudget: number | null;
	callerSpawnable: string[] | true;
	targetSpawning: true | string[] | false;
	targetSpawnDepth: number | undefined;
	targetSpawnWidth: number | undefined;
	targetVisibleTo: string[];
	envDepthCeiling: number | null;
	envWidthCeiling: number | null;
}

export interface SpawnPolicyResult {
	allowed: boolean;
	reason?: string;
	childBudget: number | null;
	spawnableAgents: string[] | true;
	effectiveWidth: number | null;
}

export interface PersistedSpawnGrant {
	spawnableAgents?: string[] | true;
	spawnBudget?: number | null;
}

interface ResumeSpawnEnv {
	grant: SpawnGrant;
	denyToolsToAdd: string[];
}

export function isVisibleToCaller(callerAgent: string | null, targetVisibleTo: string[]) {
	if (targetVisibleTo.includes("all")) return true;

	if (callerAgent === null) return targetVisibleTo.includes("root");

	return callerAgent !== "root" && targetVisibleTo.includes(callerAgent);
}

export function isCallerAllowedToSpawn(callerSpawnable: string[] | true, targetAgent: string) {
	return callerSpawnable === true || callerSpawnable.includes(targetAgent);
}

function getChildBudget(input: SpawnPolicyInput) {
	if (input.targetSpawning === false) return null;
	const callerBudget = input.callerBudget ?? Number.POSITIVE_INFINITY;

	const budget = Math.min(
		input.targetSpawnDepth ?? 1,
		callerBudget - 1,
		input.envDepthCeiling ?? Number.POSITIVE_INFINITY,
	);

	return budget > 0 ? budget : null;
}

function getEffectiveWidth(input: SpawnPolicyInput) {
	return resolveSpawnWidth({ kind: "child" }, [input.targetSpawnWidth, input.envWidthCeiling]);
}

function spawnRefusal(input: SpawnPolicyInput) {
	if (!isCallerAllowedToSpawn(input.callerSpawnable, input.targetAgent)) {
		return `Launch whitelist does not include target agent "${input.targetAgent}".`;
	}

	if (!isVisibleToCaller(input.callerAgent, input.targetVisibleTo)) {
		return `Target visible-to policy does not include this caller for agent "${input.targetAgent}".`;
	}

	return input.callerBudget !== null && input.callerBudget <= 0 ? "Launch budget is exhausted." : undefined;
}

export function resolveSpawnPolicy(input: SpawnPolicyInput) {
	const reason = spawnRefusal(input);

	return {
		allowed: reason === undefined,
		reason,
		childBudget: getChildBudget(input),
		spawnableAgents:
			input.targetSpawning === false ? [] : input.targetSpawning === true ? true : [...input.targetSpawning],
		effectiveWidth: getEffectiveWidth(input),
	} satisfies SpawnPolicyResult;
}

export function launchSpawnPolicy(targetAgent: string, agentDefs: AgentDefaults | null) {
	return resolveSpawnPolicy({
		...parseSpawnEnv(),
		targetAgent,
		targetSpawning: agentDefs?.spawning ?? false,
		targetSpawnDepth: agentDefs?.spawnDepth,
		targetSpawnWidth: agentDefs?.spawnWidth,
		targetVisibleTo: agentDefs?.visibleTo ?? ["all"],
	});
}

export function narrowSpawnBudget(
	persisted: Pick<PersistedSpawnGrant, "spawnBudget"> | undefined,
	callerBudget: number | null,
	envCeiling: number | null,
) {
	return Math.min(
		persisted?.spawnBudget ?? 0,
		(callerBudget ?? Number.POSITIVE_INFINITY) - 1,
		envCeiling ?? Number.POSITIVE_INFINITY,
	);
}

export function buildResumeSpawnEnv(
	persisted: PersistedSpawnGrant | undefined,
	narrowedBudget: number,
	effectiveWidth: number | null,
) {
	return {
		grant: {
			budget: narrowedBudget > 0 ? narrowedBudget : 0,
			spawnable: persisted?.spawnableAgents ?? [],
			width: effectiveWidth,
		},
		denyToolsToAdd: narrowedBudget > 0 ? [] : [...SPAWNING_TOOL_NAMES],
	} satisfies ResumeSpawnEnv;
}
