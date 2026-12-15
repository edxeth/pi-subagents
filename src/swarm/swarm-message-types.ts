export const SWARM_INSTRUCTIONS_MESSAGE_TYPE = "pi-subagents:swarm-instructions";

export const SWARM_STOP_MESSAGE_TYPE = "pi-subagents:swarm-stop";

export const SWARM_RESTART_MESSAGE_TYPE = "pi-subagents:swarm-restart";

export const SWARM_CONTINUE_MESSAGE_TYPE = "pi-subagents:swarm-continue";

export const SWARM_CONTINUE_STALE_MESSAGE_TYPE = "pi-subagents:swarm-continue-stale";

const LEAD_ONLY_MESSAGE_TYPES: ReadonlySet<string> = new Set([
	SWARM_INSTRUCTIONS_MESSAGE_TYPE,
	SWARM_STOP_MESSAGE_TYPE,
	SWARM_RESTART_MESSAGE_TYPE,
	SWARM_CONTINUE_MESSAGE_TYPE,
	SWARM_CONTINUE_STALE_MESSAGE_TYPE,
]);

export function isSwarmLeadMessageType(customType: string) {
	return LEAD_ONLY_MESSAGE_TYPES.has(customType);
}
