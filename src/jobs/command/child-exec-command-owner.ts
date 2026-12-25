import {
	childMaySpawn,
	childSessionFile,
	launchedDeniedTools,
	optedIntoExecCommand,
} from "../../launch-contract/child-launch-env.ts";
import { toolEntryMatches } from "../../tools/tool-name-pattern.ts";
import { EXEC_COMMAND_TOOL_NAME } from "../../tools/tool-names.ts";

// WARNING: one owner per process: with the opt-in the child helper registers exec_command and its job lifecycle, and pi-subagents itself registers neither, so Pi never sees the tool name twice.
function childHelperOwnsExecCommand() {
	return optedIntoExecCommand();
}

export function childHelperRegistersExecCommand(deniedTools: readonly string[]) {
	return childHelperOwnsExecCommand() && !deniedTools.some((entry) => toolEntryMatches(entry, EXEC_COMMAND_TOOL_NAME));
}

// WARNING: one owner per process of the session's bash and its job lifecycle (ADR 0011): the child helper in a subagent that cannot spawn, else pi-subagents itself.
export function childHelperOwnsSessionBash() {
	if (childHelperOwnsExecCommand()) return true;

	return childSessionFile() !== undefined && !childMaySpawn(launchedDeniedTools());
}
