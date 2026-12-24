import { type parseSpawnEnv } from "../launch/child-launch-env.ts";
import { loadAgentDefaults as loadAgentDefaultsFromDefinitions } from "../agents/definitions.ts";
import type { ResumeLaunchMetadata } from "./resume.ts";
import { resolveSubagentCwd } from "../launch/process/runtime-paths.ts";
import type { StoredSubagentLaunchMetadata } from "../session/session-files.ts";
import { buildResumeSpawnEnv, narrowSpawnBudget, resolveSpawnPolicy } from "../launch/spawn-policy.ts";

export function resolveResumeTargetAgent(
	launchMetadata: StoredSubagentLaunchMetadata | undefined,
	metadata: ResumeLaunchMetadata,
	input: { agent?: string },
) {
	return launchMetadata?.agent ?? metadata.agent ?? input.agent;
}

export function resolveResumeTargetCwd(records: {
	launchMetadata: StoredSubagentLaunchMetadata | undefined;
	invocationMetadataSource: StoredSubagentLaunchMetadata | undefined;
}) {
	return records.launchMetadata?.cwd ?? records.invocationMetadataSource?.cwd ?? process.cwd();
}

export function loadResumeTargetDefaults(
	targetAgent: string | undefined,
	targetCwd: string,
	trustedProjectCwd: string | null,
) {
	return targetAgent
		? loadAgentDefaultsFromDefinitions(targetAgent, undefined, targetCwd, resolveSubagentCwd, trustedProjectCwd)
		: null;
}

function resolveResumeTargetSpawning(launchMetadata: StoredSubagentLaunchMetadata | undefined) {
	return launchMetadata?.spawnableAgents === true ? true : (launchMetadata?.spawnableAgents ?? false);
}

function buildResumeSpawnPolicyInput(
	callerEnv: ReturnType<typeof parseSpawnEnv>,
	targetAgent: string | undefined,
	targetDefs: ReturnType<typeof loadResumeTargetDefaults>,
	launchMetadata: StoredSubagentLaunchMetadata | undefined,
) {
	return {
		callerAgent: callerEnv.callerAgent,
		targetAgent: targetAgent ?? "",
		callerBudget: callerEnv.callerBudget,
		callerSpawnable: callerEnv.callerSpawnable,
		targetSpawning: resolveResumeTargetSpawning(launchMetadata),
		targetSpawnDepth: launchMetadata?.spawnBudget ?? 0,
		targetSpawnWidth: targetDefs?.spawnWidth,
		targetVisibleTo: targetDefs?.visibleTo ?? ["all"],
		envDepthCeiling: callerEnv.envDepthCeiling,
		envWidthCeiling: callerEnv.envWidthCeiling,
	};
}

function resolveResumeSpawnPolicy(
	callerEnv: ReturnType<typeof parseSpawnEnv>,
	targetAgent: string | undefined,
	targetDefs: ReturnType<typeof loadResumeTargetDefaults>,
	launchMetadata: StoredSubagentLaunchMetadata | undefined,
) {
	const spawnPolicy = resolveSpawnPolicy(
		buildResumeSpawnPolicyInput(callerEnv, targetAgent, targetDefs, launchMetadata),
	);

	if (!spawnPolicy.allowed) {
		throw new Error(`Error: ${spawnPolicy.reason ?? "Launch policy denied this target."}`);
	}

	return spawnPolicy;
}

export function resolveResumeSpawnAccess(
	callerEnv: ReturnType<typeof parseSpawnEnv>,
	targetAgent: string | undefined,
	targetDefs: ReturnType<typeof loadResumeTargetDefaults>,
	launchMetadata: StoredSubagentLaunchMetadata | undefined,
) {
	const spawnPolicy = resolveResumeSpawnPolicy(callerEnv, targetAgent, targetDefs, launchMetadata);
	const narrowedSpawnBudget = narrowSpawnBudget(launchMetadata, callerEnv.callerBudget, callerEnv.envDepthCeiling);
	const resumeSpawnEnv = buildResumeSpawnEnv(launchMetadata, narrowedSpawnBudget, spawnPolicy.effectiveWidth);

	return { narrowedSpawnBudget, resumeSpawnEnv };
}
