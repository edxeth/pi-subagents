import type { AgentDefaults } from "../agents/definitions.ts";
import { type FreshLaunchPlan, freshLaunchEnv } from "../launch/prep.ts";
import type { SubagentSessionMode } from "../session/session-files.ts";
import type { SubagentParamsInput } from "../types.ts";
import { noOwnWorktree } from "../worktree/lifecycle/worktree-launch.ts";

export function getBaseSubagentEnvVars(
	prepared: Omit<FreshLaunchPlan, "subagentSessionFile"> & Partial<Pick<FreshLaunchPlan, "subagentSessionFile">>,
	params: SubagentParamsInput,
	resolveEffectiveSessionMode: (params: SubagentParamsInput, agentDefs: AgentDefaults | null) => SubagentSessionMode,
) {
	return freshLaunchEnv({ ...prepared, subagentSessionFile: prepared.subagentSessionFile ?? "child.jsonl" }, params, {
		sessionMode: resolveEffectiveSessionMode(params, prepared.agentDefs),
		verifierAttempt: false,
		appendSystemPrompt: "",
		worktree: noOwnWorktree(),
		folderWorktree: undefined,
	});
}
