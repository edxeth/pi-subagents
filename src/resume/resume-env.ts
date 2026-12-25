import { launchedAppendSystemPrompt } from "../launch/append-system.ts";
import {
	childLaunchEnv,
	INHERITED,
	launchedDeniedTools,
	launchedExtensions,
	withoutSpawnVariables,
} from "../launch-contract/child-launch-env.ts";
import { launcherFacts } from "../launch/launcher-facts.ts";
import { parseEnvString } from "../launch/process/env.ts";
import { persistedUserAgentConfigDir } from "../launch/process/runtime-paths.ts";
import { getSkillVisibilitySpec } from "../launch/skills/skill-visibility.ts";
import { getResumeCwd } from "../session/session-resume.ts";
import { childFolderWorktree, noOwnWorktree } from "../worktree/lifecycle/worktree-launch.ts";
import type { buildResumeSpawnEnv } from "../launch/spawn-policy.ts";
import { childHelperGetsExecCommand } from "../tools/policy.ts";
import type { StoredSubagentLaunchMetadata } from "../session/session-files.ts";
import { openParentInbox } from "../messaging/parent-inbox.ts";
import { openTreeDirectory } from "../messaging/tree/tree-identity.ts";
import { newRunUsageFile } from "../session/run-usage.ts";
import { completeMessageRules } from "../messaging/message-rules.ts";
import type { SubagentTimeoutVerdict } from "../child-run/timeout/timeout-sidecar.ts";

export interface ResumeEnvInput {
	sessionFile: string;
	name: string;
	invocationMetadata: StoredSubagentLaunchMetadata | undefined;
	launchMetadata: StoredSubagentLaunchMetadata | undefined;
	savedExtensions: string[] | undefined;
	resumeSpawnEnv: ReturnType<typeof buildResumeSpawnEnv>;
	previousTimeout: SubagentTimeoutVerdict | null;
	resumedAgent: string | undefined;
	resumedAutoExit: boolean;
	parentSessionFile: string | undefined;
}

export interface ResumeEnvPlan {
	envVars: Record<string, string>;
	resumeStartTime: number;
	resumedTimeout: number | undefined;
	resumedIdleTimeout: number | undefined;
}

export function buildResumeEnvVars(input: ResumeEnvInput) {
	const { invocationMetadata, launchMetadata, resumeSpawnEnv, previousTimeout } = input;
	const resumeStartTime = Date.now();
	const resumedTimeout = invocationMetadata?.timeout ?? previousTimeout?.budget?.timeoutSeconds;
	const resumedIdleTimeout = invocationMetadata?.idleTimeout ?? previousTimeout?.budget?.idleTimeoutSeconds;
	const savedExtensions = input.savedExtensions ?? launchedExtensions();
	const parentInbox = openParentInbox(input.parentSessionFile);
	const treeDirectory = openTreeDirectory();

	const envVars = childLaunchEnv(withoutSpawnVariables(parseEnvString(invocationMetadata?.env)), {
		...launcherFacts(),
		name: invocationMetadata?.name ?? input.name,
		agent: input.resumedAgent,
		sessionFile: input.sessionFile,
		parentSession: undefined,
		autoExit: input.resumedAutoExit,
		noSession: false,
		parentInbox,
		treeDirectory,
		messageRules: completeMessageRules(launchMetadata),
		replyDeadline: launchMetadata?.replyDeadline,
		timeout: resumedTimeout,
		idleTimeout: resumedIdleTimeout,
		timeoutWarnThreshold: invocationMetadata?.timeoutWarnThreshold,
		runStartedAt: resumedTimeout || resumedIdleTimeout ? resumeStartTime : INHERITED,
		wrapUp: INHERITED,
		contextWarnThreshold: invocationMetadata?.contextWarnThreshold,
		contextWarnStep: invocationMetadata?.contextWarnStep,
		// WARNING: never fall back to process.env for the grant; that would launder the parent's grant into the child.
		spawnGrant: resumeSpawnEnv.grant,
		deniedTools: new Set([...(launchMetadata?.denyTools ?? launchedDeniedTools()), ...resumeSpawnEnv.denyToolsToAdd]),
		execCommand: childHelperGetsExecCommand(
			invocationMetadata?.tools,
			invocationMetadata?.denyTools ?? [],
			resumeSpawnEnv.denyToolsToAdd.length === 0,
		),
		extensions: savedExtensions ?? INHERITED,
		skillVisibility: getSkillVisibilitySpec(invocationMetadata?.skills),
		appendSystemPrompt: launchedAppendSystemPrompt(invocationMetadata),
		runUsageFile: newRunUsageFile(input.sessionFile),
		agentConfigDir: persistedUserAgentConfigDir(invocationMetadata) || process.env.PI_CODING_AGENT_DIR || INHERITED,
		packageDir: "",
		worktree: invocationMetadata?.worktree ?? noOwnWorktree(),
		folderWorktree: childFolderWorktree(
			invocationMetadata?.worktree,
			getResumeCwd(invocationMetadata) ?? process.cwd(),
		),
	});

	return { envVars, resumeStartTime, resumedTimeout, resumedIdleTimeout } satisfies ResumeEnvPlan;
}
