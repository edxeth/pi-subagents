import { getAgentListEntries } from "../../src/roster/agent-list.ts";
import { type AgentDefaults, getEffectiveAgentDefinitions } from "../../src/agents/definitions.ts";
import { resolveSubagentNoSession } from "../../src/launch/policy.ts";
import { resolveTaskSessionMode } from "../../src/session/session-files.ts";

export function effectiveAgentsFor(baseCwd = process.cwd(), trustedProjectCwd: string | null = null) {
	return getEffectiveAgentDefinitions(baseCwd, { trustedProjectCwd });
}

export function taskSessionModeOf(agentDefs: AgentDefaults | null) {
	return resolveTaskSessionMode(agentDefs, resolveSubagentNoSession(agentDefs));
}

export function agentListEntriesFor(
	baseCwd = process.cwd(),
	trustedProjectCwd: string | null = null,
	callerHasUI = false,
) {
	return getAgentListEntries(baseCwd, trustedProjectCwd, {
		callerAgent: null,
		callerSpawnable: true,
		callerHasUI,
	}).entries;
}
