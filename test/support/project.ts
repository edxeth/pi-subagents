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
	createSurfaceSplit,
	exitStatusVar,
	getMuxBackend,
	isCmuxAvailable,
	isFishShell,
	isHerdrAvailable,
	isMuxAvailable,
	isTmuxAvailable,
	isZellijAvailable,
	muxSetupHint,
	pollForExit,
	readScreen,
	readScreenAsync,
	renameCurrentTab,
	renameWorkspace,
	sendCommand,
	sendShellCommand,
	sendShellCommandToNewSurface,
	shellEscape,
	titlesOwnTerminal,
} from "../../src/mux.ts";

export { getFlagsLaunchArgs } from "../../src/launch/prep.ts";

export { buildSkillLaunchPlan as buildSkillLaunchPlanForTest } from "../../src/launch/skills.ts";

export { shouldAwaitSubagentLaunch as shouldAwaitSubagentLaunchForTest } from "../../src/runtime/running-registry.ts";

export { clearPublishedRunningSubagentCountForTest } from "../../src/runtime/nested-lifecycle.ts";

export {
	getSubagentBatchStopMetadata as getSubagentBatchStopMetadataForTest,
	markSubagentBatchBlocking as markSubagentBatchBlockingForTest,
	requestSubagentBatchStop as requestSubagentBatchStopForTest,
} from "../../src/runtime/state.ts";

export {
	appendBranchSummary,
	copySessionFile,
	findLastAssistantMessage,
	findLastSubagentOutput,
	findLastSubagentOutputWithSource,
	findLatestAssistantContextTokens,
	getEntries,
	getEntryCount,
	getLeafId,
	getNewEntries,
	mergeNewEntries,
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
	getSubagentAgentOverrideErrorForTest,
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
	resolveSubagentConfigDir,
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

export {
	filterToolNames,
	getDeniedToolNames,
	installDeniedToolGuards,
	shouldRegisterSubagentDone,
} from "../../src/tools/denied-tools.ts";

export { default as subagentDoneExtension, isMissingOptionalDependencyForTest } from "../../src/tools/subagent-done.ts";
