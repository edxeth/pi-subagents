import { loadAgentDefaults } from "../agents/definitions.ts";
import { parseSpawnEnv } from "../launch/child-launch-env.ts";
import { resolveSubagentCwd } from "../launch/process/runtime-paths.ts";
import { buildResumeSpawnEnv, narrowSpawnBudget, resolveSpawnPolicy } from "../launch/spawn-policy.ts";
import type { StoredSubagentLaunchMetadata } from "../session/session-files.ts";

export function resolveResumeSpawnAccess(
	targetAgent: string | undefined,
	launchMetadata: StoredSubagentLaunchMetadata | undefined,
	trustedProjectCwd: string | null,
) {
	const targetDefs = targetAgent
		? loadAgentDefaults(
				targetAgent,
				undefined,
				launchMetadata?.cwd ?? process.cwd(),
				resolveSubagentCwd,
				trustedProjectCwd,
			)
		: null;

	const caller = parseSpawnEnv();

	const spawnPolicy = resolveSpawnPolicy({
		...caller,
		targetAgent: targetAgent ?? "",
		targetSpawning: launchMetadata?.spawnableAgents ?? false,
		targetSpawnDepth: launchMetadata?.spawnBudget ?? 0,
		targetSpawnWidth: targetDefs?.spawnWidth,
		targetVisibleTo: targetDefs?.visibleTo ?? ["all"],
	});

	if (!spawnPolicy.allowed) {
		throw new Error(`Error: ${spawnPolicy.reason ?? "Launch policy denied this target."}`);
	}

	const narrowedSpawnBudget = narrowSpawnBudget(launchMetadata, caller.callerBudget, caller.envDepthCeiling);

	return {
		narrowedSpawnBudget,
		resumeSpawnEnv: buildResumeSpawnEnv(launchMetadata, narrowedSpawnBudget, spawnPolicy.effectiveWidth),
	};
}
