import { getCacheRoot } from "../cache-paths.ts";
import { buildAppendSystemPromptEnv } from "../launch/append-system.ts";
import { CHILD_CONTEXT_BOUNDARY_SYSTEM_PROMPT } from "../launch/context-boundary.ts";
import { parseEnvString } from "../launch/process/env.ts";
import { persistedUserAgentConfigDir } from "../launch/process/runtime-paths.ts";
import { getSkillVisibilitySpec, PI_SUBAGENT_SKILL_VISIBILITY } from "../launch/skills/skill-visibility.ts";
import { getResumeCwd } from "./resume.ts";
import {
	childWorktreeEnv,
	folderWorktreeEnv,
	persistedChildWorktreeEnv,
} from "../worktree/lifecycle/worktree-launch.ts";
import { buildResumeSpawnEnv } from "../launch/spawn-policy.ts";
import { execCommandOptInEnv } from "../tools/policy.ts";
import type { StoredSubagentLaunchMetadata } from "../session/session-files.ts";
import { openParentInbox } from "../messaging/parent-inbox.ts";
import { openTreeDirectory } from "../messaging/tree/tree-identity.ts";
import { launchJobLogEnv } from "../jobs/log/job-log-folders.ts";
import { PI_SUBAGENT_TREE_DIR } from "../messaging/tree/tree-membership.ts";
import { newRunUsageFile, PI_SUBAGENT_RUN_USAGE_FILE } from "../session/run-usage.ts";
import { messageRuleEnv, parentIdentityEnv } from "../messaging/message-rules.ts";
import { noSessionEnv } from "../session/ephemeral-session.ts";
import { PI_SUBAGENT_REPLY_DEADLINE } from "../messaging/questions/reply-deadline.ts";
import type { SubagentTimeoutVerdict } from "../child-run/timeout/timeout-sidecar.ts";
import { PI_SUBAGENT_CONTEXT_WARN_STEP, PI_SUBAGENT_CONTEXT_WARN_THRESHOLD } from "../child/context-reminders.ts";
import {
	PI_SUBAGENT_IDLE_TIMEOUT,
	PI_SUBAGENT_TIMEOUT,
	PI_SUBAGENT_TIMEOUT_STARTED_AT,
	PI_SUBAGENT_TIMEOUT_WARN_THRESHOLD,
} from "../child/timeout-reminders.ts";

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

interface ResumeEnvPlan {
	envVars: Record<string, string>;
	resumeStartTime: number;
	resumedTimeout: number | undefined;
	resumedIdleTimeout: number | undefined;
}

export function buildResumeEnvVars(input: ResumeEnvInput) {
	const envVars: Record<string, string> = {};

	restoreConfiguredResumeEnv(envVars, input.invocationMetadata);

	Object.assign(
		envVars,
		buildAppendSystemPromptEnv({
			inheritAppendSystem: input.invocationMetadata?.inheritAppendSystem === true,
			systemPromptMode: input.invocationMetadata?.systemPromptMode,
			systemPrompt: input.invocationMetadata?.systemPrompt,
			boundarySystemPrompt: input.invocationMetadata?.boundarySystemPrompt
				? CHILD_CONTEXT_BOUNDARY_SYSTEM_PROMPT
				: undefined,
		}),
	);

	applyResumeAgentConfigDirEnv(envVars, input.invocationMetadata);
	applyResumeDenyToolsEnv(envVars, input.launchMetadata, input.resumeSpawnEnv);
	applyResumeGrantEnv(envVars, input.resumeSpawnEnv);
	Object.assign(
		envVars,
		execCommandOptInEnv(
			input.invocationMetadata?.tools,
			input.invocationMetadata?.denyTools ?? [],
			input.resumeSpawnEnv.denyToolsToAdd.length === 0,
		),
	);
	applyResumeExtensionEnv(envVars, input.savedExtensions);
	envVars[PI_SUBAGENT_SKILL_VISIBILITY] = getSkillVisibilitySpec(input.invocationMetadata?.skills);
	applyResumeContextEnv(envVars, input.invocationMetadata);

	const budget = applyResumeBudgetEnv(envVars, input.invocationMetadata, input.previousTimeout);

	applyResumeIdentityEnv(envVars, {
		sessionFile: input.sessionFile,
		name: input.name,
		agent: input.resumedAgent,
		invocationMetadata: input.invocationMetadata,
		resumedAutoExit: input.resumedAutoExit,
	});
	envVars.PI_SUBAGENT_PARENT_INBOX = openParentInbox(input.parentSessionFile);
	envVars[PI_SUBAGENT_TREE_DIR] = openTreeDirectory();
	Object.assign(envVars, launchJobLogEnv());
	Object.assign(envVars, messageRuleEnv(input.launchMetadata));
	envVars[PI_SUBAGENT_REPLY_DEADLINE] = input.launchMetadata?.replyDeadline
		? String(input.launchMetadata.replyDeadline)
		: "";
	Object.assign(envVars, parentIdentityEnv(), noSessionEnv(false));

	Object.assign(
		envVars,
		input.invocationMetadata?.worktree
			? persistedChildWorktreeEnv(input.invocationMetadata.worktree)
			: childWorktreeEnv(undefined),
		folderWorktreeEnv(input.invocationMetadata?.worktree, getResumeCwd(input.invocationMetadata) ?? process.cwd()),
	);

	return {
		envVars,
		resumeStartTime: budget.resumeStartTime,
		resumedTimeout: budget.resumedTimeout,
		resumedIdleTimeout: budget.resumedIdleTimeout,
	} satisfies ResumeEnvPlan;
}

function restoreConfiguredResumeEnv(
	envVars: Record<string, string>,
	invocationMetadata: StoredSubagentLaunchMetadata | undefined,
) {
	if (!invocationMetadata?.env) return;

	const configuredEnv = parseEnvString(invocationMetadata.env);

	for (const key of [
		"PI_SUBAGENT_SPAWN_DEPTH",
		"PI_SUBAGENT_SPAWN_WIDTH",
		"PI_SUBAGENT_SPAWN_WIDTH_EFFECTIVE",
		"PI_SUBAGENT_SPAWN_BUDGET",
		"PI_SUBAGENT_SPAWNABLE",
	]) {
		delete configuredEnv[key];
	}

	Object.assign(envVars, configuredEnv);
}

function applyResumeAgentConfigDirEnv(
	envVars: Record<string, string>,
	invocationMetadata: StoredSubagentLaunchMetadata | undefined,
) {
	const agentConfigDir = persistedUserAgentConfigDir(invocationMetadata);

	if (agentConfigDir) {
		envVars.PI_CODING_AGENT_DIR = agentConfigDir;
	} else if (process.env.PI_CODING_AGENT_DIR) {
		envVars.PI_CODING_AGENT_DIR = process.env.PI_CODING_AGENT_DIR;
	}
}

function applyResumeDenyToolsEnv(
	envVars: Record<string, string>,
	launchMetadata: StoredSubagentLaunchMetadata | undefined,
	resumeSpawnEnv: ReturnType<typeof buildResumeSpawnEnv>,
) {
	const denyTools = collectPersistedDenyTools(launchMetadata);

	for (const toolName of resumeSpawnEnv.denyToolsToAdd) denyTools.add(toolName);

	envVars.PI_DENY_TOOLS = [...denyTools].join(",");
}

function collectPersistedDenyTools(launchMetadata: StoredSubagentLaunchMetadata | undefined) {
	if (launchMetadata?.denyTools) return new Set<string>(launchMetadata.denyTools);

	const denyTools = new Set<string>();

	for (const toolName of (process.env.PI_DENY_TOOLS ?? "")
		.split(",")
		.map((rawToolName) => rawToolName.trim())
		.filter(Boolean)) {
		denyTools.add(toolName);
	}

	return denyTools;
}

// WARNING: never fall back to process.env for grant variables; that would launder the parent's grant into the child.
function applyResumeGrantEnv(envVars: Record<string, string>, resumeSpawnEnv: ReturnType<typeof buildResumeSpawnEnv>) {
	envVars.PI_SUBAGENT_SPAWN_BUDGET = resumeSpawnEnv.PI_SUBAGENT_SPAWN_BUDGET;
	envVars.PI_SUBAGENT_SPAWNABLE = resumeSpawnEnv.PI_SUBAGENT_SPAWNABLE;
	envVars.PI_SUBAGENT_SPAWN_WIDTH_EFFECTIVE = resumeSpawnEnv.PI_SUBAGENT_SPAWN_WIDTH_EFFECTIVE;
}

function applyResumeExtensionEnv(envVars: Record<string, string>, savedExtensions: string[] | undefined) {
	if (savedExtensions !== undefined) {
		envVars.PI_SUBAGENT_EXTENSIONS = savedExtensions.join(",");
	} else if (process.env.PI_SUBAGENT_EXTENSIONS) {
		envVars.PI_SUBAGENT_EXTENSIONS = process.env.PI_SUBAGENT_EXTENSIONS;
	}
}

function applyResumeContextEnv(
	envVars: Record<string, string>,
	invocationMetadata: StoredSubagentLaunchMetadata | undefined,
) {
	envVars[PI_SUBAGENT_CONTEXT_WARN_THRESHOLD] = invocationMetadata?.contextWarnThreshold ?? "";
	envVars[PI_SUBAGENT_CONTEXT_WARN_STEP] = invocationMetadata?.contextWarnStep ?? "";
}

function applyResumeBudgetEnv(
	envVars: Record<string, string>,
	invocationMetadata: StoredSubagentLaunchMetadata | undefined,
	previousTimeout: SubagentTimeoutVerdict | null,
) {
	const resumeStartTime = Date.now();
	const budget = resolveResumeTimeoutBudget(invocationMetadata, previousTimeout);

	setResumeTimeoutEnv(envVars, invocationMetadata, budget, resumeStartTime);

	return { resumeStartTime, ...budget };
}

function resolveResumeTimeoutBudget(
	invocationMetadata: StoredSubagentLaunchMetadata | undefined,
	previousTimeout: SubagentTimeoutVerdict | null,
) {
	return {
		resumedTimeout: invocationMetadata?.timeout ?? previousTimeout?.budget?.timeoutSeconds,
		resumedIdleTimeout: invocationMetadata?.idleTimeout ?? previousTimeout?.budget?.idleTimeoutSeconds,
	};
}

function setResumeTimeoutEnv(
	envVars: Record<string, string>,
	invocationMetadata: StoredSubagentLaunchMetadata | undefined,
	budget: { resumedTimeout: number | undefined; resumedIdleTimeout: number | undefined },
	resumeStartTime: number,
) {
	envVars[PI_SUBAGENT_TIMEOUT] = budget.resumedTimeout ? String(budget.resumedTimeout) : "";
	envVars[PI_SUBAGENT_IDLE_TIMEOUT] = budget.resumedIdleTimeout ? String(budget.resumedIdleTimeout) : "";
	envVars[PI_SUBAGENT_TIMEOUT_WARN_THRESHOLD] = invocationMetadata?.timeoutWarnThreshold ?? "";

	if (budget.resumedTimeout || budget.resumedIdleTimeout) {
		envVars[PI_SUBAGENT_TIMEOUT_STARTED_AT] = String(resumeStartTime);
	}
}

function applyResumeIdentityEnv(
	envVars: Record<string, string>,
	identity: {
		sessionFile: string;
		name: string;
		agent: string | undefined;
		invocationMetadata: StoredSubagentLaunchMetadata | undefined;
		resumedAutoExit: boolean;
	},
) {
	envVars.PI_SUBAGENT_NAME = identity.invocationMetadata?.name ?? identity.name;
	envVars.PI_SUBAGENT_AGENT = identity.agent ?? "";
	envVars.PI_SUBAGENT_SESSION = identity.sessionFile;
	envVars.PI_SUBAGENT_PARENT_SESSION = "";
	envVars.PI_SUBAGENT_SURFACE = "";
	envVars[PI_SUBAGENT_RUN_USAGE_FILE] = newRunUsageFile(identity.sessionFile);
	envVars.PI_SUBAGENT_AUTO_EXIT = identity.resumedAutoExit ? "1" : "";
	envVars.PI_PACKAGE_DIR = "";
	envVars.PI_SUBAGENT_CACHE_DIR = getCacheRoot();
}
