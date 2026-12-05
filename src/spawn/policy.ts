import { SPAWNING_TOOL_NAMES } from "../tools/tool-names.ts";
import { MAX_SPAWN_WIDTH } from "../runtime/spawn-width.ts";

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
	failingSide?: "whitelist" | "visible-to" | "budget";
	childBudget: number | null;
	spawnableAgents: string[] | true;
	effectiveWidth: number | null;
}

interface ParsedSpawnEnv {
	callerAgent: string | null;
	callerBudget: number | null;
	envDepthCeiling: number | null;
	envWidthCeiling: number | null;
	callerSpawnable: string[] | true;
}

export interface PersistedSpawnGrant {
	spawnableAgents?: string[] | true;
	spawnBudget?: number | null;
}

interface ResumeSpawnEnv {
	PI_SUBAGENT_SPAWN_BUDGET: string;
	PI_SUBAGENT_SPAWNABLE: string;
	PI_SUBAGENT_SPAWN_WIDTH_EFFECTIVE: string;
	denyToolsToAdd: string[];
}

const SPAWNABLE_ANY = "true";

function parseNonNegativeInteger(value: string | undefined) {
	if (value === undefined || !/^\d+$/.test(value.trim())) return null;
	const parsed = Number(value.trim());

	return Number.isSafeInteger(parsed) ? parsed : null;
}

function parseSpawnBudget(value: string | undefined) {
	if (value === undefined) return null;
	const parsed = parseNonNegativeInteger(value);

	return parsed === null ? 0 : parsed;
}

function parseSpawnable(value: string | undefined) {
	if (value === undefined) return true satisfies string[] | true;

	if (value.trim() === SPAWNABLE_ANY || value.trim() === "all") return true satisfies string[] | true;

	return value
		.split(",")
		.map((name) => name.trim())
		.filter(Boolean) satisfies string[] | true;
}

function isVisibleToCaller(callerAgent: string | null, targetVisibleTo: string[]) {
	if (targetVisibleTo.includes("all")) return true;

	if (callerAgent === null) return targetVisibleTo.includes("root");

	return callerAgent !== "root" && targetVisibleTo.includes(callerAgent);
}

function isCallerAllowedToSpawn(callerSpawnable: string[] | true, targetAgent: string) {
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
	const width = Math.min(
		input.targetSpawnWidth ?? Number.POSITIVE_INFINITY,
		input.envWidthCeiling ?? Number.POSITIVE_INFINITY,
		MAX_SPAWN_WIDTH,
	);

	return Number.isFinite(width) ? width : null;
}

export function resolveSpawnPolicy(input: SpawnPolicyInput) {
	const childBudget = getChildBudget(input);

	const spawnableAgents =
		input.targetSpawning === false ? [] : input.targetSpawning === true ? true : [...input.targetSpawning];

	const effectiveWidth = getEffectiveWidth(input);

	if (!isCallerAllowedToSpawn(input.callerSpawnable, input.targetAgent)) {
		return {
			allowed: false,
			reason: `Launch whitelist does not include target agent "${input.targetAgent}".`,
			failingSide: "whitelist",
			childBudget,
			spawnableAgents,
			effectiveWidth,
		} satisfies SpawnPolicyResult;
	}

	if (!isVisibleToCaller(input.callerAgent, input.targetVisibleTo)) {
		return {
			allowed: false,
			reason: `Target visible-to policy does not include this caller for agent "${input.targetAgent}".`,
			failingSide: "visible-to",
			childBudget,
			spawnableAgents,
			effectiveWidth,
		} satisfies SpawnPolicyResult;
	}

	if (input.callerBudget !== null && input.callerBudget <= 0) {
		return {
			allowed: false,
			reason: "Launch budget is exhausted.",
			failingSide: "budget",
			childBudget,
			spawnableAgents,
			effectiveWidth,
		} satisfies SpawnPolicyResult;
	}

	return {
		allowed: true,
		childBudget,
		spawnableAgents,
		effectiveWidth,
	} satisfies SpawnPolicyResult;
}

export function parseSpawnEnv(env: Record<string, string | undefined>) {
	return {
		callerAgent: env.PI_SUBAGENT_AGENT?.trim() || null,
		callerBudget: parseSpawnBudget(env.PI_SUBAGENT_SPAWN_BUDGET),
		envDepthCeiling: parseNonNegativeInteger(env.PI_SUBAGENT_SPAWN_DEPTH),
		envWidthCeiling: parseNonNegativeInteger(
			env.PI_SUBAGENT_AGENT?.trim() && env.PI_SUBAGENT_SPAWN_WIDTH_EFFECTIVE !== undefined
				? env.PI_SUBAGENT_SPAWN_WIDTH_EFFECTIVE
				: env.PI_SUBAGENT_SPAWN_WIDTH,
		),
		callerSpawnable: parseSpawnable(env.PI_SUBAGENT_SPAWNABLE),
	} satisfies ParsedSpawnEnv;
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
		PI_SUBAGENT_SPAWN_BUDGET: String(narrowedBudget > 0 ? narrowedBudget : 0),
		PI_SUBAGENT_SPAWNABLE: persisted?.spawnableAgents === true ? "true" : (persisted?.spawnableAgents ?? []).join(","),
		PI_SUBAGENT_SPAWN_WIDTH_EFFECTIVE: effectiveWidth === null ? "" : String(effectiveWidth),
		denyToolsToAdd: narrowedBudget > 0 ? [] : [...SPAWNING_TOOL_NAMES],
	} satisfies ResumeSpawnEnv;
}
