export const SWARM_ENTRY_TYPE = {
	state: "pi-subagents:swarm",
	staleAsk: "pi-subagents:swarm-continue-void",
} as const;

export const SWARM_MESSAGE_TYPE = {
	instructions: "pi-subagents:swarm-instructions",
	stop: "pi-subagents:swarm-stop",
	restart: "pi-subagents:swarm-restart",
	ask: "pi-subagents:swarm-continue",
	staleAskNote: "pi-subagents:swarm-continue-stale",
} as const;

const LEAD_ONLY_MESSAGE_TYPES: ReadonlySet<string> = new Set(Object.values(SWARM_MESSAGE_TYPE));

export function isSwarmLeadMessageType(customType: string) {
	return LEAD_ONLY_MESSAGE_TYPES.has(customType);
}
