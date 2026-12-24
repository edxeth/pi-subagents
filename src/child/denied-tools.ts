import { launchedDeniedTools } from "../launch/child-launch-env.ts";
import { SUBAGENT_DONE_TOOL_NAME } from "../tools/tool-names.ts";
import { toolEntryMatches } from "../tools/tool-name-pattern.ts";

export function getDeniedToolNames(autoExit: boolean, launchedDenied: readonly string[] = launchedDeniedTools()) {
	const denied = [...launchedDenied];

	if (autoExit && !denied.includes(SUBAGENT_DONE_TOOL_NAME)) {
		denied.push(SUBAGENT_DONE_TOOL_NAME);
	}

	return denied;
}

export function filterToolNames(toolNames: string[], deniedTools: string[]) {
	const seen = new Set<string>();

	return toolNames.filter((name) => {
		if (!name || deniedTools.some((entry) => toolEntryMatches(entry, name)) || seen.has(name)) return false;
		seen.add(name);

		return true;
	});
}

export function shouldRegisterSubagentDone(autoExit: boolean, deniedTools: string[], isInteractive = false) {
	if (deniedTools.includes(SUBAGENT_DONE_TOOL_NAME)) return false;

	if (autoExit) return false;

	if (isInteractive) return false;

	return true;
}
