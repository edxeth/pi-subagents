import { launchedAppendSystemPrompt } from "../launch/append-system.ts";
import {
	childLaunchEnv,
	INHERITED,
	launchedDeniedTools,
	launchedExtensions,
	type SpawnGrant,
	withoutSpawnVariables,
} from "../launch-contract/child-launch-env.ts";
import { launcherFacts } from "../launch/launcher-facts.ts";
import { resolveTimeoutWarnThreshold } from "../launch/policy.ts";
import type { AgentDefaults } from "../agents/definitions.ts";
import { parseEnvString } from "../agents/agent-env.ts";
import { persistedUserAgentConfigDir } from "../launch/process/runtime-paths.ts";
import { getSkillVisibilitySpec } from "../launch/skills/skill-visibility.ts";
import { getResumeCwd } from "../session/session-resume.ts";
import { childFolderWorktree, noOwnWorktree } from "../worktree/lifecycle/worktree-launch.ts";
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
	spawnGrant: SpawnGrant;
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
	resumedOnTimeout: AgentDefaults["onTimeout"];
}

export function buildResumeEnvVars(input: ResumeEnvInput) {
	const { invocationMetadata, launchMetadata, spawnGrant, previousTimeout } = input;
	const resumeStartTime = Date.now();
	const resumedTimeout = invocationMetadata?.timeout ?? previousTimeout?.budget?.timeoutSeconds;
	const resumedIdleTimeout = invocationMetadata?.idleTimeout ?? previousTimeout?.budget?.idleTimeoutSeconds;

	const resumedOnTimeout =
		invocationMetadata?.onTimeout ?? (previousTimeout?.blocksResume ? "block-resume" : undefined);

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
		timeoutWarnThreshold: resolveTimeoutWarnThreshold({
			timeout: resumedTimeout,
			timeoutWarnThreshold: invocationMetadata?.timeoutWarnThreshold,
		}),
		timeoutBlocksResume: resumedOnTimeout === "block-resume",
		runStartedAt: resumedTimeout || resumedIdleTimeout ? resumeStartTime : INHERITED,
		contextWarnThreshold: invocationMetadata?.contextWarnThreshold,
		contextWarnStep: invocationMetadata?.contextWarnStep,
		// WARNING: never fall back to process.env for the grant; that would launder the parent's grant into the child.
		spawnGrant,
		deniedTools: launchMetadata?.denyTools ?? launchedDeniedTools(),
		execCommand: childHelperGetsExecCommand(
			invocationMetadata?.tools,
			invocationMetadata?.denyTools ?? [],
			spawnGrant.budget > 0,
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

	return { envVars, resumeStartTime, resumedTimeout, resumedIdleTimeout, resumedOnTimeout } satisfies ResumeEnvPlan;
}
