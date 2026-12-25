import { loadAgentDefaults } from "../agents/definitions.ts";
import { parseSpawnEnv, type SpawnGrant } from "../launch-contract/child-launch-env.ts";
import { resolveSpawnPolicy } from "../launch/spawn-policy.ts";
import type { StoredSubagentLaunchMetadata } from "../session/session-files.ts";

type StoredSpawnGrant = Pick<StoredSubagentLaunchMetadata, "spawnBudget" | "spawnableAgents">;

type CallerSpawnLimits = Pick<ReturnType<typeof parseSpawnEnv>, "callerBudget" | "envDepthCeiling">;

export function narrowSpawnGrant(
	stored: StoredSpawnGrant | undefined,
	caller: CallerSpawnLimits,
	width: number | null,
) {
	const budget = Math.min(
		stored?.spawnBudget ?? 0,
		(caller.callerBudget ?? Number.POSITIVE_INFINITY) - 1,
		caller.envDepthCeiling ?? Number.POSITIVE_INFINITY,
	);

	return { budget: Math.max(0, budget), spawnable: stored?.spawnableAgents ?? [], width } satisfies SpawnGrant;
}

export function resolveResumeSpawnGrant(
	targetAgent: string | undefined,
	launchMetadata: StoredSubagentLaunchMetadata | undefined,
	trustedProjectCwd: string | null,
) {
	const targetDefs = targetAgent
		? loadAgentDefaults(targetAgent, launchMetadata?.cwd ?? process.cwd(), trustedProjectCwd)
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

	return narrowSpawnGrant(launchMetadata, caller, spawnPolicy.effectiveWidth);
}
