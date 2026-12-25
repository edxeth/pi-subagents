import { buildSkillLaunchPlan } from "../../src/launch/skills/skills.ts";

export { getSessionCacheDir } from "../../src/cache-paths.ts";

export { shouldAutoExitOnAgentEnd, shouldMarkUserTookOver } from "../../src/child/auto-exit.ts";

export {
	closeSurface,
	createSurface,
	isMuxAvailable,
	muxSetupHint,
	releaseGroupedPlacement,
	sendShellCommand,
	sendShellCommandToNewSurface,
	shellEscape,
} from "../../src/mux.ts";

export { exitStatusVar, isFishShell } from "../../src/mux/core.ts";

export { readScreenAsync } from "../../src/mux/io.ts";

export { pollForExit } from "../../src/mux/poll.ts";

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
	getNewEntries,
} from "../../src/session/session.ts";

export { default as subagentsExtension } from "../../src/subagents.ts";

export { filterToolNames, getDeniedToolNames, shouldRegisterSubagentDone } from "../../src/child/denied-tools.ts";

export { installSubagentDone as subagentDoneExtension } from "../../src/child/subagent-done.ts";
