import { toolEntryMatches } from "./tool-name-pattern.ts";
import { EXEC_COMMAND_TOOL_NAME, PI_SUBAGENT_EXEC_COMMAND } from "./tool-names.ts";

// WARNING: one owner per process: with the opt-in the child helper registers exec_command and its job lifecycle, and pi-subagents itself registers neither, so Pi never sees the tool name twice.
export function childHelperOwnsExecCommand(env: NodeJS.ProcessEnv = process.env) {
	return env[PI_SUBAGENT_EXEC_COMMAND] === "1";
}

export function childHelperRegistersExecCommand(deniedTools: readonly string[], env: NodeJS.ProcessEnv = process.env) {
	return (
		childHelperOwnsExecCommand(env) && !deniedTools.some((entry) => toolEntryMatches(entry, EXEC_COMMAND_TOOL_NAME))
	);
}
