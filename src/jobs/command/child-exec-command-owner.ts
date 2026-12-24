import {
	childMaySpawn,
	childSessionFile,
	launchedDeniedTools,
	optedIntoExecCommand,
} from "../../launch/child-launch-env.ts";
import { toolEntryMatches } from "../../tools/tool-name-pattern.ts";
import { EXEC_COMMAND_TOOL_NAME } from "../../tools/tool-names.ts";

// WARNING: one owner per process: with the opt-in the child helper registers exec_command and its job lifecycle, and pi-subagents itself registers neither, so Pi never sees the tool name twice.
export function childHelperOwnsExecCommand(env: NodeJS.ProcessEnv = process.env) {
	return optedIntoExecCommand(env);
}

export function childHelperRegistersExecCommand(deniedTools: readonly string[], env: NodeJS.ProcessEnv = process.env) {
	return (
		childHelperOwnsExecCommand(env) && !deniedTools.some((entry) => toolEntryMatches(entry, EXEC_COMMAND_TOOL_NAME))
	);
}

// WARNING: one owner per process of the session's bash and its job lifecycle (ADR 0011): the child helper in a subagent that cannot spawn, else pi-subagents itself.
export function childHelperOwnsSessionBash(env: NodeJS.ProcessEnv = process.env) {
	if (childHelperOwnsExecCommand(env)) return true;

	return childSessionFile(env) !== undefined && !childMaySpawn(launchedDeniedTools(env));
}
