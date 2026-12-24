import { toolEntryMatches } from "../../tools/tool-name-pattern.ts";
import { EXEC_COMMAND_TOOL_NAME, PI_SUBAGENT_EXEC_COMMAND, SUBAGENT_TOOL_NAME } from "../../tools/tool-names.ts";

// WARNING: one owner per process: with the opt-in the child helper registers exec_command and its job lifecycle, and pi-subagents itself registers neither, so Pi never sees the tool name twice.
export function childHelperOwnsExecCommand(env: NodeJS.ProcessEnv = process.env) {
	return env[PI_SUBAGENT_EXEC_COMMAND] === "1";
}

export function childHelperRegistersExecCommand(deniedTools: readonly string[], env: NodeJS.ProcessEnv = process.env) {
	return (
		childHelperOwnsExecCommand(env) && !deniedTools.some((entry) => toolEntryMatches(entry, EXEC_COMMAND_TOOL_NAME))
	);
}

// WARNING: one owner per process of the session's bash and its job lifecycle (ADR 0011): the child helper in a subagent that cannot spawn, else pi-subagents itself. A launch denies the spawning tools by exact name.
export function childHelperOwnsSessionBash(env: NodeJS.ProcessEnv = process.env) {
	if (childHelperOwnsExecCommand(env)) return true;

	if (!env.PI_SUBAGENT_SESSION) return false;

	return (env.PI_DENY_TOOLS ?? "")
		.split(",")
		.map((entry) => entry.trim())
		.includes(SUBAGENT_TOOL_NAME);
}
