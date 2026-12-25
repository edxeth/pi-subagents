import { launchedDeniedTools } from "../launch-contract/child-launch-env.ts";
import { SUBAGENT_DONE_TOOL_NAME } from "../tools/tool-names.ts";
import { toolEntryMatches } from "../tools/tool-name-pattern.ts";

export function getDeniedToolNames(autoExit: boolean, launchedDenied: readonly string[] = launchedDeniedTools()) {
	const denied = [...launchedDenied];

	if (autoExit && !denied.includes(SUBAGENT_DONE_TOOL_NAME)) {
		denied.push(SUBAGENT_DONE_TOOL_NAME);
	}

	return denied;
}

function isDenied(name: string, deniedTools: readonly string[]) {
	return deniedTools.some((entry) => toolEntryMatches(entry, name));
}

export function filterToolNames(toolNames: readonly string[], deniedTools: readonly string[]) {
	return [...new Set(toolNames)].filter((name) => name && !isDenied(name, deniedTools));
}

export function shouldRegisterSubagentDone(deniedTools: readonly string[], isInteractive: boolean) {
	return !isInteractive && !isDenied(SUBAGENT_DONE_TOOL_NAME, deniedTools);
}
