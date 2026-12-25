import { buildSkillLaunchPlan } from "../../src/launch/skills/skills.ts";

export { getSessionCacheDir } from "../../src/cache-paths.ts";

export {
	closeSurface,
	createSurface,
	isMuxAvailable,
	releaseGroupedPlacement,
	sendShellCommand,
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

export { findLastSubagentOutputWithSource, getEntries, getNewEntries } from "../../src/session/session.ts";

export { default as subagentsExtension } from "../../src/subagents.ts";

export { filterToolNames, getDeniedToolNames } from "../../src/child/denied-tools.ts";

export { installSubagentDone as subagentDoneExtension } from "../../src/child/subagent-done.ts";
