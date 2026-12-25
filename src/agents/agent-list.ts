import { type AgentDefaults, getEffectiveAgentDefinitions, type ResolvedAgentDefinition } from "./definitions.ts";
import { rosterMessaging } from "./roster-messaging.ts";
import {
	isInteractiveAgent,
	resolveSubagentNoSession,
	resolveSubagentWorktree,
	shouldUseBackgroundLaunch,
} from "../launch/policy.ts";
import { isCallerAllowedToSpawn, isVisibleToCaller } from "../launch/spawn-policy.ts";
import { isHerdrAppSetup } from "../mux/herdr-app-setup.ts";
import { resolveTaskSessionMode } from "../session/session-files.ts";

export interface AgentListEntry extends ResolvedAgentDefinition {
	sessionMode: NonNullable<AgentDefaults["sessionMode"]>;
	backgroundLaunch: boolean;
	ownWorktree: boolean;
	asksParent: boolean;
	messagingSummary?: string;
}

export interface AgentListOptions {
	callerAgent: string | null;
	callerSpawnable: string[] | true;
	callerHasUI: boolean;
}

export interface AgentList {
	entries: AgentListEntry[];
	hiddenInteractive: string[];
}

function mayLaunch(caller: AgentListOptions, agent: ResolvedAgentDefinition) {
	return (
		(caller.callerAgent === null || isCallerAllowedToSpawn(caller.callerSpawnable, agent.name)) &&
		isVisibleToCaller(caller.callerAgent, agent.visibleTo)
	);
}

function withoutPanelessInteractiveAgents(listed: ResolvedAgentDefinition[], callerHasUI: boolean) {
	const interactive = callerHasUI ? listed.filter(isInteractiveAgent) : [];

	if (interactive.length === 0 || isHerdrAppSetup()) return { offered: listed, hiddenInteractive: [] };

	return {
		offered: listed.filter((agent) => !isInteractiveAgent(agent)),
		hiddenInteractive: interactive.map((agent) => agent.name),
	};
}

function agentListEntry(
	agent: ResolvedAgentDefinition,
	messaging: ReturnType<ReturnType<typeof rosterMessaging>>,
	callerHasUI: boolean,
) {
	return {
		...agent,
		...messaging,
		sessionMode: resolveTaskSessionMode(agent, resolveSubagentNoSession(agent)),
		backgroundLaunch: shouldUseBackgroundLaunch({}, agent, callerHasUI),
		// WARNING: the launch policy makes no worktree for a verifier agent, because the supervisor makes one per attempt.
		ownWorktree: resolveSubagentWorktree(agent) || agent.llmAsVerifier === true,
	} satisfies AgentListEntry;
}

export function getAgentListEntries(baseCwd: string, trustedProjectCwd: string | null, options: AgentListOptions) {
	const listed = getEffectiveAgentDefinitions(baseCwd, { trustedProjectCwd }).filter(
		(agent) => agent.description?.trim() && mayLaunch(options, agent),
	);

	const { offered, hiddenInteractive } = withoutPanelessInteractiveAgents(listed, options.callerHasUI);
	const messagingOf = rosterMessaging(offered);

	return {
		entries: offered.map((agent) => agentListEntry(agent, messagingOf(agent), options.callerHasUI)),
		hiddenInteractive,
	} satisfies AgentList;
}
