import { buildSkillLaunchPlan } from "../../src/launch/skills/skills.ts";

export {
	getProjectName,
	getCacheRoot,
	getProjectCacheDir,
	getSessionCacheDir,
	resolveProjectRoot,
	resolveSessionCachePath,
} from "../../src/cache-paths.ts";

export { shouldAutoExitOnAgentEnd, shouldMarkUserTookOver } from "../../src/child/auto-exit.ts";

export {
	closeSurface,
	createSurface,
	exitStatusVar,
	isFishShell,
	isMuxAvailable,
	muxSetupHint,
	pollForExit,
	readScreen,
	readScreenAsync,
	releaseGroupedPlacement,
	sendCommand,
	sendShellCommand,
	sendShellCommandToNewSurface,
	shellEscape,
} from "../../src/mux.ts";

export { getFlagsLaunchArgs } from "../../src/launch/prep.ts";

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

export { shouldAwaitSubagentLaunch as shouldAwaitSubagentLaunchForTest } from "../../src/child-run/running-registry.ts";

export { clearPublishedRunningSubagentCountForTest } from "../../src/child-run/nested-lifecycle.ts";

export {
	getSubagentBatchStopMetadata as getSubagentBatchStopMetadataForTest,
	markSubagentBatchBlocking as markSubagentBatchBlockingForTest,
	requestSubagentBatchStop as requestSubagentBatchStopForTest,
} from "../../src/child-run/state.ts";

export {
	findLastSubagentOutputWithSource,
	findLatestAssistantContextSnapshot,
	getEntries,
	getEntryCount,
	getLeafId,
	getNewEntries,
} from "../../src/session/session.ts";

export {
	buildChildContextBoundaryForTest,
	buildChildContextBoundarySystemPromptForTest,
	buildPersistedSubagentLaunchMetadataForTest,
	buildPiPromptArgsForTest,
	buildResumePiArgsForTest,
	buildShellChangeDirectoryPrefixForTest,
	buildSubagentSessionTitleForTest,
	default as subagentsExtension,
	enforceAgentFrontmatterForTest,
	getAgentListEntriesForTest,
	getApprovalLaunchArgsForTest,
	getBaseSubagentEnvVarsForTest,
	getCompletedSubagentResultForTest,
	getEffectiveAgentDefinitionsForTest,
	getExtensionLaunchArgsForTest,
	getLaunchedSubagentResultForTest,
	getNoSessionSeedModeForTest,
	getPersistedApprovalLaunchArgsForTest,
	getPersistedSessionParityArgsForTest,
	getPiInvocationForTest,
	getPreparedSessionLaunchArgsForTest,
	getResumeCwdForTest,
	getShellReadyDelayMs,
	getStartedSubagentDetailsForTest,
	getSubagentAgentRequirementErrorForTest,
	getSubagentChildProcessEnvForTest,
	getSubagentDisplayTitleForTest,
	getSubagentNameErrorForTest,
	getSubagentsExtensionPathForTest,
	getSubagentToolAllowlistForTest,
	getSubagentToolDeniedNamesForTest,
	getSubagentToolLaunchArgsForTest,
	getSubagentToolsWarningForTest,
	getTerminalAssistantSummaryAfterLaunchForTest,
	getTerminalAssistantSummaryForTest,
	isOneShotPromptInvocationForTest,
	isPreparedChildSpawningAllowedForTest,
	parseEnvStringForTest,
	publishRunningSubagentCountForTest,
	readSubagentLaunchMetadataForTest,
	renderAgentListSectionForTest,
	renderSubagentWidgetForTest,
	resetSubagentStateForTest,
	resolveAvailableModelRefForTest,
	resolveDenyToolsForTest,
	resolveEffectiveSessionModeForTest,
	resolveResumeLaunchMetadataForInvocationForTest,
	resolveResumeLaunchMetadataForTest,
	resolveSubagentBlockingForTest,
	resolveSubagentExtensionsForTest,
	resolveSubagentNoContextFilesForTest,
	resolveSubagentNoSessionForTest,
	resolveSubagentReportContextUsageForTest,
	resolveSubagentRuntimePathsForTest,
	resolveTaskSessionModeForTest,
	routeDetachedSubagentCompletionForTest,
	seedSubagentSessionFileForTest,
	setRunningSubagentForTest,
	shouldReapStableTerminalSummaryForTest,
	shutdownSubagentsForTest,
	waitForSubagentForTest,
	withToolWarningForTest,
	writeResumeTaskArtifactForTest,
	writeSubagentLaunchMetadataEntryForTest,
	writeSubagentModelStateEntriesForTest,
	writeSystemPromptArtifactForTest,
} from "../../src/subagents.ts";

export { filterToolNames, getDeniedToolNames, shouldRegisterSubagentDone } from "../../src/child/denied-tools.ts";

export { installSubagentDone as subagentDoneExtension } from "../../src/child/subagent-done.ts";
