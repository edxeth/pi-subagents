import { runningSubagents } from "./state.ts";

export function directChildren() {
	return [...runningSubagents.values()].filter(
		(child) => child.verifiedRunDir === undefined && child.verifiedRunId === undefined,
	);
}
