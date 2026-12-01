import { buildSkillLaunchPlan } from "../../src/launch/skills.ts";

export {
	getArtifactProjectName,
	getArtifactStorageRoot,
	getProjectArtifactsDir,
	getSessionArtifactDir,
	resolveArtifactProjectRoot,
	resolveSessionArtifactPath,
} from "../../src/artifact-storage.ts";

export { shouldAutoExitOnAgentEnd, shouldMarkUserTookOver } from "../../src/auto-exit.ts";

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

export { shouldAwaitSubagentLaunch as shouldAwaitSubagentLaunchForTest } from "../../src/runtime/running-registry.ts";

export { clearPublishedRunningSubagentCountForTest } from "../../src/runtime/nested-lifecycle.ts";

export {
	getSubagentBatchStopMetadata as getSubagentBatchStopMetadataForTest,
	markSubagentBatchBlocking as markSubagentBatchBlockingForTest,
	requestSubagentBatchStop as requestSubagentBatchStopForTest,
} from "../../src/runtime/state.ts";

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
	getAgentListSignatureForTest,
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
	isInitialPromptInvocationForTest,
	isOneShotPromptInvocationForTest,
	isPreparedChildSpawningAllowedForTest,
	parseEnvStringForTest,
	publishRunningSubagentCountForTest,
	readSubagentLaunchMetadataForTest,
	renderAgentListReminderForTest,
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
	shouldForceSynchronousLaunchForTest,
	shouldReapStableTerminalSummaryForTest,
	shutdownSubagentsForTest,
	waitForSubagentForTest,
	withToolWarningForTest,
	writeResumeTaskArtifactForTest,
	writeSubagentLaunchMetadataEntryForTest,
	writeSubagentModelStateEntriesForTest,
	writeSystemPromptArtifactForTest,
} from "../../src/subagents.ts";

export { filterToolNames, getDeniedToolNames, shouldRegisterSubagentDone } from "../../src/tools/denied-tools.ts";

export { default as subagentDoneExtension } from "../../src/tools/subagent-done.ts";
