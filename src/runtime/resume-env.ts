import { getArtifactStorageRoot } from "../artifact-storage.ts";
import { buildAppendSystemInheritancePlan } from "../launch/append-system.ts";
import { CHILD_CONTEXT_BOUNDARY_SYSTEM_PROMPT } from "../launch/context-boundary.ts";
import { parseEnvString } from "../launch/env.ts";
import { getSkillVisibilitySpec, PI_SUBAGENT_SKILL_VISIBILITY } from "../launch/skill-visibility.ts";
import { persistedChildWorktreeEnv } from "../launch/worktree-launch.ts";
import { buildResumeSpawnEnv } from "../spawn/policy.ts";
import type { StoredSubagentLaunchMetadata } from "../session/session-files.ts";
import { openParentInbox } from "./parent-inbox.ts";
import { openTreeDirectory } from "./tree-identity.ts";
import { PI_SUBAGENT_TREE_DIR } from "./tree-membership.ts";
import { messageRuleEnv, parentIdentityEnv } from "./message-rules.ts";
import { PI_SUBAGENT_REPLY_DEADLINE } from "./reply-deadline.ts";
import type { SubagentTimeoutVerdict } from "../session/timeout-sidecar.ts";
import { PI_SUBAGENT_CONTEXT_WARN_STEP, PI_SUBAGENT_CONTEXT_WARN_THRESHOLD } from "../tools/context-reminders.ts";
import {
	PI_SUBAGENT_IDLE_TIMEOUT,
	PI_SUBAGENT_TIMEOUT,
	PI_SUBAGENT_TIMEOUT_STARTED_AT,
	PI_SUBAGENT_TIMEOUT_WARN_THRESHOLD,
} from "../tools/timeout-reminders.ts";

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
	/** The session file of the session that resumes the child, which becomes its parent. */
	parentSessionFile: string | undefined;
}

export interface ResumeEnvPlan {
	envVars: Record<string, string>;
	resumeStartTime: number;
	resumedTimeout: number | undefined;
	resumedIdleTimeout: number | undefined;
}

/**
 * Assemble the resumed child's environment, one responsibility per helper, in
 * the write order the launch contract expects: user-configured values are
 * restored first so internal PI vars below can override them, grants are
 * written unconditionally last-writer-wins, and the budget phase stamps the
 * fresh start time.
 */
export function buildResumeEnvVars(input: ResumeEnvInput): ResumeEnvPlan {
	const envVars: Record<string, string> = {};

	// Restore user-configured env vars from the original launch FIRST,
	// so internal PI vars below can override them if needed.
	restoreConfiguredResumeEnv(envVars, input.invocationMetadata);

	Object.assign(
		envVars,
		buildAppendSystemInheritancePlan({
			inheritAppendSystem: input.invocationMetadata?.inheritAppendSystem === true,
			systemPromptMode: input.invocationMetadata?.systemPromptMode,
			systemPrompt: input.invocationMetadata?.systemPrompt,
			boundarySystemPrompt: input.invocationMetadata?.boundarySystemPrompt
				? CHILD_CONTEXT_BOUNDARY_SYSTEM_PROMPT
				: undefined,
		}).env,
	);

	applyResumeAgentConfigDirEnv(envVars, input.invocationMetadata);
	applyResumeDenyToolsEnv(envVars, input.launchMetadata, input.resumeSpawnEnv);
	applyResumeGrantEnv(envVars, input.resumeSpawnEnv);
	applyResumeExtensionEnv(envVars, input.savedExtensions);
	envVars[PI_SUBAGENT_SKILL_VISIBILITY] = getSkillVisibilitySpec(input.invocationMetadata?.skills);
	applyResumeContextAndTitleEnv(envVars, input.invocationMetadata);

	const budget = applyResumeBudgetEnv(envVars, input.invocationMetadata, input.previousTimeout);

	applyResumeIdentityEnv(envVars, {
		sessionFile: input.sessionFile,
		name: input.name,
		agent: input.resumedAgent,
		invocationMetadata: input.invocationMetadata,
		resumedAutoExit: input.resumedAutoExit,
	});
	envVars.PI_SUBAGENT_PARENT_INBOX = openParentInbox(input.parentSessionFile);
	// The resumed child joins the tree of the session that resumes it, as its parent inbox above does.
	envVars[PI_SUBAGENT_TREE_DIR] = openTreeDirectory();
	// The first launch record owns the rules, like the grants: a record the child appended cannot widen them.
	Object.assign(envVars, messageRuleEnv(input.launchMetadata));
	// Like the rules: the launch's reply deadline, blank (the default) for a launch that recorded none.
	envVars[PI_SUBAGENT_REPLY_DEADLINE] = input.launchMetadata?.replyDeadline
		? String(input.launchMetadata.replyDeadline)
		: "";
	// The parent is the session that resumes the child, as its inbox above is.
	Object.assign(envVars, parentIdentityEnv());

	// Last, as at launch: neither frontmatter env nor anything above can replace the worktree a child runs in.
	if (input.invocationMetadata?.worktree) {
		Object.assign(envVars, persistedChildWorktreeEnv(input.invocationMetadata.worktree));
	}

	return {
		envVars,
		resumeStartTime: budget.resumeStartTime,
		resumedTimeout: budget.resumedTimeout,
		resumedIdleTimeout: budget.resumedIdleTimeout,
	};
}

/**
 * Strip internal spawn-grant vars from the persisted frontmatter env so a
 * forged or stale value cannot override the narrowed grant written below.
 */
function restoreConfiguredResumeEnv(
	envVars: Record<string, string>,
	invocationMetadata: StoredSubagentLaunchMetadata | undefined,
): void {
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
): void {
	if (invocationMetadata?.agentConfigDir) {
		envVars.PI_CODING_AGENT_DIR = invocationMetadata.agentConfigDir;
	} else if (process.env.PI_CODING_AGENT_DIR) {
		envVars.PI_CODING_AGENT_DIR = process.env.PI_CODING_AGENT_DIR;
	}
}

/**
 * Deny-tools precedence: persisted launch metadata wins, the parent's env is
 * only a fallback for sessions that never persisted metadata, and the spawn
 * policy's additions always apply on top.
 */
function applyResumeDenyToolsEnv(
	envVars: Record<string, string>,
	launchMetadata: StoredSubagentLaunchMetadata | undefined,
	resumeSpawnEnv: ReturnType<typeof buildResumeSpawnEnv>,
): void {
	const denyTools = collectPersistedDenyTools(launchMetadata);

	for (const toolName of resumeSpawnEnv.denyToolsToAdd) denyTools.add(toolName);

	if (denyTools.size > 0) envVars.PI_DENY_TOOLS = [...denyTools].join(",");
}

function collectPersistedDenyTools(launchMetadata: StoredSubagentLaunchMetadata | undefined): Set<string> {
	const denyTools = new Set<string>();

	if (launchMetadata?.denyTools?.length) {
		for (const toolName of launchMetadata.denyTools) denyTools.add(toolName);
	} else if (process.env.PI_DENY_TOOLS) {
		for (const toolName of process.env.PI_DENY_TOOLS.split(",")
			.map((rawToolName) => rawToolName.trim())
			.filter(Boolean)) {
			denyTools.add(toolName);
		}
	}

	return denyTools;
}

// These grant variables are deliberately unconditional. Unlike the deny-tools
// fallback above, inheriting process.env here would launder the parent's grant.
function applyResumeGrantEnv(
	envVars: Record<string, string>,
	resumeSpawnEnv: ReturnType<typeof buildResumeSpawnEnv>,
): void {
	envVars.PI_SUBAGENT_SPAWN_BUDGET = resumeSpawnEnv.PI_SUBAGENT_SPAWN_BUDGET;
	envVars.PI_SUBAGENT_SPAWNABLE = resumeSpawnEnv.PI_SUBAGENT_SPAWNABLE;
	envVars.PI_SUBAGENT_SPAWN_WIDTH_EFFECTIVE = resumeSpawnEnv.PI_SUBAGENT_SPAWN_WIDTH_EFFECTIVE;
}

function applyResumeExtensionEnv(envVars: Record<string, string>, savedExtensions: string[] | undefined): void {
	if (savedExtensions !== undefined) {
		envVars.PI_SUBAGENT_EXTENSIONS = savedExtensions.join(",");
	} else if (process.env.PI_SUBAGENT_EXTENSIONS) {
		envVars.PI_SUBAGENT_EXTENSIONS = process.env.PI_SUBAGENT_EXTENSIONS;
	}
}

// The tab-title toggle travels with the context vars: both are per-invocation
// presentation settings restored for the resumed child.
function applyResumeContextAndTitleEnv(
	envVars: Record<string, string>,
	invocationMetadata: StoredSubagentLaunchMetadata | undefined,
): void {
	if (process.env.PI_SUBAGENT_ENABLE_SET_TAB_TITLE === "1") {
		envVars.PI_SUBAGENT_ENABLE_SET_TAB_TITLE = "1";
	}

	envVars[PI_SUBAGENT_CONTEXT_WARN_THRESHOLD] = invocationMetadata?.contextWarnThreshold ?? "";
	envVars[PI_SUBAGENT_CONTEXT_WARN_STEP] = invocationMetadata?.contextWarnStep ?? "";
}

/**
 * Budget inheritance: a resumed run is bounded exactly like the launch that
 * created the session, so resuming a child that ran away cannot run away
 * unbounded. The start time is stamped here, at the budget phase, after task
 * expansion and the rest of the environment work.
 */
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

// Launch metadata is authoritative; the previous verdict is the fallback for
// sessions that never persisted any.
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
): void {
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
): void {
	envVars.PI_SUBAGENT_NAME = identity.invocationMetadata?.name ?? identity.name;
	envVars.PI_SUBAGENT_AGENT = identity.agent ?? "";
	envVars.PI_SUBAGENT_SESSION = identity.sessionFile;
	envVars.PI_SUBAGENT_AUTO_EXIT = identity.resumedAutoExit ? "1" : "";
	envVars.PI_PACKAGE_DIR = "";
	envVars.PI_ARTIFACT_PROJECT_ROOT = getArtifactStorageRoot();
}
