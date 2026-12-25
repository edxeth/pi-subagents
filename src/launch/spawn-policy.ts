import type { AgentDefaults } from "../agents/definitions.ts";
import { parseSpawnEnv } from "../launch-contract/child-launch-env.ts";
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

export function isVisibleToCaller(callerAgent: string | null, targetVisibleTo: string[]) {
	if (targetVisibleTo.includes("all")) return true;

	if (callerAgent === null) return targetVisibleTo.includes("root");

	return callerAgent !== "root" && targetVisibleTo.includes(callerAgent);
}

export function isCallerAllowedToSpawn(callerSpawnable: string[] | true, targetAgent: string) {
	return callerSpawnable === true || callerSpawnable.includes(targetAgent);
}

export type CallerSpawnLimits = Pick<SpawnPolicyInput, "callerBudget" | "envDepthCeiling">;

export function childSpawnBudget(depth: number, { callerBudget, envDepthCeiling }: CallerSpawnLimits) {
	const unlimited = Number.POSITIVE_INFINITY;

	return Math.max(0, Math.min(depth, (callerBudget ?? unlimited) - 1, envDepthCeiling ?? unlimited));
}

function getChildBudget(input: SpawnPolicyInput) {
	if (input.targetSpawning === false) return null;

	return childSpawnBudget(input.targetSpawnDepth ?? 1, input) || null;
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
