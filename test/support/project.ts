import { buildSkillLaunchPlan } from "../../src/launch/skills/skills.ts";

export { getSessionCacheDir } from "../../src/cache-paths.ts";

export { shouldAutoExitOnAgentEnd, shouldMarkUserTookOver } from "../../src/child/auto-exit.ts";

export {
	closeSurface,
	createSurface,
	exitStatusVar,
	isFishShell,
	isMuxAvailable,
	muxSetupHint,
	pollForExit,
	releaseGroupedPlacement,
	sendShellCommand,
	sendShellCommandToNewSurface,
	shellEscape,
} from "../../src/mux.ts";

export { readScreenAsync } from "../../src/mux/io.ts";

export { getFlagsLaunchArgs } from "../../src/launch/process/child-project-trust.ts";

export function buildSkillLaunchPlanForTest(
	rawSkills: string | undefined,
	rawInjectSkills: string | undefined,
	cwd: string,
	agentDir?: string,
	extensionSpecs?: string[],
	projectTrusted = false,
) {
	return buildSkillLaunchPlan(rawSkills, rawInjectSkills, cwd, agentDir, extensionSpecs, projectTrusted);
}

export {
	findLastSubagentOutputWithSource,
	findLatestAssistantContextSnapshot,
	getEntries,
	getEntryCount,
	getLeafId,
	getNewEntries,
} from "../../src/session/session.ts";

export { default as subagentsExtension } from "../../src/subagents.ts";

export { filterToolNames, getDeniedToolNames, shouldRegisterSubagentDone } from "../../src/child/denied-tools.ts";

export { installSubagentDone as subagentDoneExtension } from "../../src/child/subagent-done.ts";
