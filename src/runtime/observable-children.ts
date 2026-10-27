import type { RunningSubagent } from "../types.ts";
import { runningSubagents } from "./state.ts";

/**
 * The running children this session may observe: ordinary direct children.
 * A verified run's registry entry is left out: it fronts a supervised fan-out,
 * and its session file is only the first candidate's, not the logical run's.
 */
export function directChildren(): RunningSubagent[] {
	return [...runningSubagents.values()].filter(
		(child) => child.verifiedRunDir === undefined && child.verifiedRunId === undefined,
	);
}
