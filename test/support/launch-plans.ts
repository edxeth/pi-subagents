import type { AgentDefaults } from "../../src/agents/definitions.ts";
import { resolveAvailableModelRef } from "../../src/launch/child-launch-plan.ts";
import {
	type FreshLaunchPlan,
	freshLaunchEnv,
	getPreparedSessionLaunchArgs,
	isPreparedChildSpawningAllowed,
	type PreparedSubagentLaunch,
} from "../../src/launch/prep.ts";
import { launchSpawnPolicy } from "../../src/launch/spawn-policy.ts";
import { getSkillVisibilitySpec } from "../../src/launch/skills/skill-visibility.ts";
import type { SubagentSessionMode } from "../../src/session/session-files.ts";
import { getSubagentToolLaunchArgs, resolveDenyTools } from "../../src/tools/policy.ts";
import type { SubagentParamsInput } from "../../src/types.ts";
import { noOwnWorktree } from "../../src/worktree/lifecycle/worktree-launch.ts";

export function getBaseSubagentEnvVars(
	prepared: Omit<FreshLaunchPlan, "subagentSessionFile" | "spawnPolicy"> &
		Partial<Pick<FreshLaunchPlan, "subagentSessionFile" | "spawnPolicy">>,
	params: SubagentParamsInput,
	resolveEffectiveSessionMode: (params: SubagentParamsInput, agentDefs: AgentDefaults | null) => SubagentSessionMode,
) {
	const plan: FreshLaunchPlan = {
		...prepared,
		subagentSessionFile: prepared.subagentSessionFile ?? "child.jsonl",
		spawnPolicy: prepared.spawnPolicy ?? launchSpawnPolicy(params.agent, prepared.agentDefs),
	};

	return freshLaunchEnv(plan, params, {
		sessionMode: resolveEffectiveSessionMode(params, prepared.agentDefs),
		verifierAttempt: false,
		appendSystemPrompt: "",
		worktree: noOwnWorktree(),
		folderWorktree: undefined,
	});
}

export function baseLaunchEnvOf(agentDefs: AgentDefaults | null) {
	return getBaseSubagentEnvVars(
		{
			agentDefs,
			denySet: new Set<string>(),
			runtimePaths: { localAgentConfigDir: null },
			sessionFile: "parent.jsonl",
			skillLaunchPlan: { visibilitySpec: getSkillVisibilitySpec(agentDefs?.skills) },
		},
		{ agent: "tester", name: "child", title: "Child task", task: "Task" },
		() => "lineage-only",
	);
}

export function resolveFixtureModelRef(
	model: string | undefined,
	thinking: string | undefined,
	explicitThinking: boolean,
	parentModelRef?: string,
) {
	return resolveAvailableModelRef(
		model,
		thinking,
		explicitThinking,
		{
			getAvailable: () => [
				{
					provider: "zai-messages",
					id: "glm-5-turbo",
					thinkingLevelMap: { high: null },
				},
				{
					provider: "zai-messages",
					id: "glm-5.1",
					thinkingLevelMap: { high: "high" },
				},
				{
					provider: "other",
					id: "glm-5.1",
					thinkingLevelMap: { high: "high" },
				},
			],
		},
		parentModelRef,
	);
}

export function toolAllowlistFor(tools?: string, deniedTools: Iterable<string> = [], spawningAllowed = false) {
	const args = toolLaunchArgsFor(tools, deniedTools, spawningAllowed);
	const flag = args.indexOf("--tools");

	return flag === -1 ? [] : args[flag + 1].split(",");
}

export function toolLaunchArgsFor(tools?: string, deniedTools: Iterable<string> = [], spawningAllowed = false) {
	return getSubagentToolLaunchArgs(tools, new Set(deniedTools), spawningAllowed);
}

export function toolModeDeniedNames(tools?: string, deniedTools: Iterable<string> = []) {
	return [...resolveDenyTools({ spawning: true, denyTools: [...deniedTools].join(",") }, tools)];
}

export function isSpawningAllowedWithBudget(childBudget: number | null) {
	return isPreparedChildSpawningAllowed({
		spawnPolicy: { allowed: true, childBudget, spawnableAgents: true, effectiveWidth: null },
	});
}

export function sessionLaunchArgsFor(
	agentDefs: AgentDefaults | null | Pick<PreparedSubagentLaunch, "agentDefs" | "subagentSessionFile" | "sessionTitle">,
) {
	return getPreparedSessionLaunchArgs(
		agentDefs && "subagentSessionFile" in agentDefs ? agentDefs : { agentDefs, subagentSessionFile: "child.jsonl" },
	);
}
