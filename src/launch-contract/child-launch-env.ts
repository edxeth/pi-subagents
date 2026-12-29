import { commaSeparated } from "../agents/frontmatter.ts";
import { type MessageRule, parseMessageRule } from "../agents/message-rule-syntax.ts";
import { SPAWNING_TOOL_NAMES, SUBAGENT_TOOL_NAME } from "../tools/tool-names.ts";

const PI_DENY_TOOLS = "PI_DENY_TOOLS";

const PI_SUBAGENT_AGENT = "PI_SUBAGENT_AGENT";

export const PI_SUBAGENT_APPEND_SYSTEM_PROMPT = "PI_SUBAGENT_APPEND_SYSTEM_PROMPT";

const PI_SUBAGENT_AUTO_EXIT = "PI_SUBAGENT_AUTO_EXIT";

export const PI_SUBAGENT_CACHE_DIR = "PI_SUBAGENT_CACHE_DIR";

const PI_SUBAGENT_CONTEXT_WARN_STEP = "PI_SUBAGENT_CONTEXT_WARN_STEP";

const PI_SUBAGENT_CONTEXT_WARN_THRESHOLD = "PI_SUBAGENT_CONTEXT_WARN_THRESHOLD";

const PI_SUBAGENT_DISABLE_MESSAGING = "PI_SUBAGENT_DISABLE_MESSAGING";

export const PI_SUBAGENT_DISABLE_OBSERVATION = "PI_SUBAGENT_DISABLE_OBSERVATION";

export const PI_SUBAGENT_DISABLE_SESSION_BASH = "PI_SUBAGENT_DISABLE_SESSION_BASH";

const PI_SUBAGENT_EXEC_COMMAND = "PI_SUBAGENT_EXEC_COMMAND";

const PI_SUBAGENT_EXTENSIONS = "PI_SUBAGENT_EXTENSIONS";

const PI_SUBAGENT_FOLDER_WORKTREE = "PI_SUBAGENT_FOLDER_WORKTREE";

const PI_SUBAGENT_FOLDER_WORKTREE_RECORDS = "PI_SUBAGENT_FOLDER_WORKTREE_RECORDS";

export const PI_SUBAGENT_IDLE_TIMEOUT = "PI_SUBAGENT_IDLE_TIMEOUT";

export const PI_SUBAGENT_JOB_LOG_DIR = "PI_SUBAGENT_JOB_LOG_DIR";

export const PI_SUBAGENT_JOB_LOG_ERROR = "PI_SUBAGENT_JOB_LOG_ERROR";

const PI_SUBAGENT_MESSAGE_FROM = "PI_SUBAGENT_MESSAGE_FROM";

const PI_SUBAGENT_MESSAGE_TO = "PI_SUBAGENT_MESSAGE_TO";

const PI_SUBAGENT_NAME = "PI_SUBAGENT_NAME";

const PI_SUBAGENT_NO_SESSION = "PI_SUBAGENT_NO_SESSION";

const PI_SUBAGENT_PARENT_AGENT = "PI_SUBAGENT_PARENT_AGENT";

const PI_SUBAGENT_PARENT_INBOX = "PI_SUBAGENT_PARENT_INBOX";

const PI_SUBAGENT_PARENT_PID = "PI_SUBAGENT_PARENT_PID";

const PI_SUBAGENT_PARENT_SESSION = "PI_SUBAGENT_PARENT_SESSION";

export const PI_SUBAGENT_REPLY_DEADLINE = "PI_SUBAGENT_REPLY_DEADLINE";

const PI_SUBAGENT_REPOSITORY_ROOT = "PI_SUBAGENT_REPOSITORY_ROOT";

export const PI_SUBAGENT_RUN_USAGE_FILE = "PI_SUBAGENT_RUN_USAGE_FILE";

const PI_SUBAGENT_SESSION = "PI_SUBAGENT_SESSION";

export const PI_SUBAGENT_SKILL_VISIBILITY = "PI_SUBAGENT_SKILL_VISIBILITY";

const PI_SUBAGENT_SPAWNABLE = "PI_SUBAGENT_SPAWNABLE";

const PI_SUBAGENT_SPAWN_BUDGET = "PI_SUBAGENT_SPAWN_BUDGET";

const PI_SUBAGENT_SPAWN_DEPTH = "PI_SUBAGENT_SPAWN_DEPTH";

const PI_SUBAGENT_SPAWN_WIDTH = "PI_SUBAGENT_SPAWN_WIDTH";

const PI_SUBAGENT_SPAWN_WIDTH_EFFECTIVE = "PI_SUBAGENT_SPAWN_WIDTH_EFFECTIVE";

const PI_SUBAGENT_SURFACE = "PI_SUBAGENT_SURFACE";

export const PI_SUBAGENT_TIMEOUT = "PI_SUBAGENT_TIMEOUT";

const PI_SUBAGENT_TIMEOUT_BLOCKS_RESUME = "PI_SUBAGENT_TIMEOUT_BLOCKS_RESUME";

export const PI_SUBAGENT_TIMEOUT_STARTED_AT = "PI_SUBAGENT_TIMEOUT_STARTED_AT";

export const PI_SUBAGENT_TIMEOUT_WARN_THRESHOLD = "PI_SUBAGENT_TIMEOUT_WARN_THRESHOLD";

const PI_SUBAGENT_TREE_DIR = "PI_SUBAGENT_TREE_DIR";

const PI_SUBAGENT_VF_RUN_DIR = "PI_SUBAGENT_VF_RUN_DIR";

const PI_SUBAGENT_WORKTREE_BRANCH = "PI_SUBAGENT_WORKTREE_BRANCH";

const PI_SUBAGENT_WORKTREE_PARENT_ROOT = "PI_SUBAGENT_WORKTREE_PARENT_ROOT";

const PI_SUBAGENT_WORKTREE_PATH = "PI_SUBAGENT_WORKTREE_PATH";

const PI_SUBAGENT_WORKTREE_RECORDS = "PI_SUBAGENT_WORKTREE_RECORDS";

const PI_SUBAGENT_WORKTREE_ROOT = "PI_SUBAGENT_WORKTREE_ROOT";

export const LAUNCHER_ONLY_VARIABLES: readonly string[] = [PI_SUBAGENT_DISABLE_SESSION_BASH];

const SPAWNABLE_ANY = "true";

type ReadableEnv = Readonly<Record<string, string | undefined>>;

// WARNING: the launch writes no value, so the child gets the agent's own env value, else the launcher's: name it only for a fact whose inherited value is meant to pass.
export const INHERITED = Symbol("inherited");

type OrInherited<T> = T | typeof INHERITED;

export interface SpawnGrant {
	budget: number;
	spawnable: readonly string[] | true;
	width: number | null;
}

export interface OwnWorktree {
	root: string;
	worktreePath: string;
	parentRoot: string;
	recordsFolder: string;
	branch: string;
	repositoryRoot: OrInherited<string>;
}

export interface FolderWorktree {
	worktreePath: string;
	recordsFolder: string;
}

export interface LaunchedMessageRules {
	messageTo: string;
	messageFrom: string;
}

export interface JobLogPlace {
	folder: string;
	error: string;
}

export interface ChildLaunchFacts {
	name: string;
	agent: string | undefined;
	sessionFile: string;
	parentSession: string | undefined;
	autoExit: boolean | undefined;
	noSession: boolean | undefined;
	launcherAgent: string;
	launcherPid: number;
	parentInbox: string | undefined;
	treeDirectory: string | undefined;
	messageRules: LaunchedMessageRules;
	replyDeadline: OrInherited<number | undefined>;
	timeout: number | undefined;
	idleTimeout: number | undefined;
	timeoutWarnThreshold: number | undefined;
	// WARNING: the child records it with its own report phase, and it cannot read it from its session: a standalone session holds no launch metadata.
	timeoutBlocksResume: boolean;
	runStartedAt: OrInherited<number>;
	contextWarnThreshold: string | undefined;
	contextWarnStep: string | undefined;
	spawnGrant: SpawnGrant;
	deniedTools: Iterable<string>;
	execCommand: boolean;
	extensions: OrInherited<readonly string[]>;
	skillVisibility: string;
	appendSystemPrompt: string;
	runUsageFile: string;
	jobLog: JobLogPlace;
	cacheRoot: string;
	agentConfigDir: OrInherited<string>;
	packageDir: string;
	worktree: OwnWorktree;
	folderWorktree: FolderWorktree | undefined;
}

function flag(on: boolean | undefined) {
	return on ? "1" : "";
}

function positive(value: number | string | undefined) {
	return value ? String(value) : "";
}

// WARNING: a child without a spawn budget never sees the spawning tools, whatever its own deny list says.
function childDeniedTools(deniedTools: Iterable<string>, spawnBudget: number) {
	return [...new Set([...deniedTools, ...(spawnBudget > 0 ? [] : SPAWNING_TOOL_NAMES)])].join(",");
}

function launchVariables(facts: ChildLaunchFacts) {
	const { spawnGrant, worktree, folderWorktree, replyDeadline, runStartedAt, extensions } = facts;

	return {
		[PI_SUBAGENT_NAME]: facts.name,
		[PI_SUBAGENT_AGENT]: facts.agent ?? "",
		[PI_SUBAGENT_SESSION]: facts.sessionFile,
		[PI_SUBAGENT_PARENT_SESSION]: facts.parentSession ?? "",
		[PI_SUBAGENT_SURFACE]: "",
		[PI_SUBAGENT_AUTO_EXIT]: flag(facts.autoExit),
		[PI_SUBAGENT_NO_SESSION]: flag(facts.noSession),
		[PI_SUBAGENT_PARENT_AGENT]: facts.launcherAgent,
		[PI_SUBAGENT_PARENT_PID]: String(facts.launcherPid),
		[PI_SUBAGENT_PARENT_INBOX]: facts.parentInbox ?? "",
		[PI_SUBAGENT_TREE_DIR]: facts.treeDirectory ?? "",
		[PI_SUBAGENT_MESSAGE_TO]: facts.messageRules.messageTo,
		[PI_SUBAGENT_MESSAGE_FROM]: facts.messageRules.messageFrom,
		[PI_SUBAGENT_REPLY_DEADLINE]: replyDeadline === INHERITED ? INHERITED : positive(replyDeadline),
		[PI_SUBAGENT_TIMEOUT]: positive(facts.timeout),
		[PI_SUBAGENT_IDLE_TIMEOUT]: positive(facts.idleTimeout),
		[PI_SUBAGENT_TIMEOUT_WARN_THRESHOLD]: positive(facts.timeoutWarnThreshold),
		[PI_SUBAGENT_TIMEOUT_BLOCKS_RESUME]: flag(facts.timeoutBlocksResume),
		[PI_SUBAGENT_TIMEOUT_STARTED_AT]: runStartedAt === INHERITED ? INHERITED : String(runStartedAt),
		[PI_SUBAGENT_CONTEXT_WARN_THRESHOLD]: facts.contextWarnThreshold ?? "",
		[PI_SUBAGENT_CONTEXT_WARN_STEP]: facts.contextWarnStep ?? "",
		[PI_SUBAGENT_SPAWN_BUDGET]: String(spawnGrant.budget),
		[PI_SUBAGENT_SPAWNABLE]: spawnGrant.spawnable === true ? SPAWNABLE_ANY : spawnGrant.spawnable.join(","),
		[PI_SUBAGENT_SPAWN_WIDTH_EFFECTIVE]: spawnGrant.width === null ? "" : String(spawnGrant.width),
		[PI_DENY_TOOLS]: childDeniedTools(facts.deniedTools, spawnGrant.budget),
		[PI_SUBAGENT_EXEC_COMMAND]: flag(facts.execCommand),
		[PI_SUBAGENT_EXTENSIONS]: extensions === INHERITED ? INHERITED : extensions.join(","),
		[PI_SUBAGENT_SKILL_VISIBILITY]: facts.skillVisibility,
		[PI_SUBAGENT_APPEND_SYSTEM_PROMPT]: facts.appendSystemPrompt,
		[PI_SUBAGENT_RUN_USAGE_FILE]: facts.runUsageFile,
		[PI_SUBAGENT_JOB_LOG_DIR]: facts.jobLog.folder,
		[PI_SUBAGENT_JOB_LOG_ERROR]: facts.jobLog.error,
		[PI_SUBAGENT_CACHE_DIR]: facts.cacheRoot,
		PI_CODING_AGENT_DIR: facts.agentConfigDir,
		PI_PACKAGE_DIR: facts.packageDir,
		[PI_SUBAGENT_WORKTREE_ROOT]: worktree.root,
		[PI_SUBAGENT_WORKTREE_PATH]: worktree.worktreePath,
		[PI_SUBAGENT_WORKTREE_PARENT_ROOT]: worktree.parentRoot,
		[PI_SUBAGENT_WORKTREE_RECORDS]: worktree.recordsFolder,
		[PI_SUBAGENT_WORKTREE_BRANCH]: worktree.branch,
		[PI_SUBAGENT_REPOSITORY_ROOT]: worktree.repositoryRoot,
		[PI_SUBAGENT_FOLDER_WORKTREE]: folderWorktree?.worktreePath ?? "",
		[PI_SUBAGENT_FOLDER_WORKTREE_RECORDS]: folderWorktree?.recordsFolder ?? "",
	} satisfies Record<string, OrInherited<string>>;
}

// WARNING: a child inherits its launcher's environment, so every fact is written at every launch, also blank: an unset variable leaks the launcher's own value.
export function childLaunchEnv(configuredEnv: Readonly<Record<string, string>>, facts: ChildLaunchFacts) {
	const written = Object.entries(launchVariables(facts)).filter(
		(entry): entry is [string, string] => entry[1] !== INHERITED,
	);

	return { ...configuredEnv, ...Object.fromEntries(written) };
}

// WARNING: an agent's env never sets its own spawn rights.
export function withoutSpawnVariables(configuredEnv: Readonly<Record<string, string>>) {
	const {
		[PI_SUBAGENT_SPAWN_DEPTH]: _depth,
		[PI_SUBAGENT_SPAWN_WIDTH]: _width,
		[PI_SUBAGENT_SPAWN_WIDTH_EFFECTIVE]: _effectiveWidth,
		[PI_SUBAGENT_SPAWN_BUDGET]: _budget,
		[PI_SUBAGENT_SPAWNABLE]: _spawnable,
		...allowed
	} = configuredEnv;

	return allowed;
}

export function placeChildInSurface(launchEnv: Record<string, string>, surface: string) {
	launchEnv[PI_SUBAGENT_SURFACE] = surface;
}

export function stampRunStart(launchEnv: Record<string, string>, startTime: number) {
	launchEnv[PI_SUBAGENT_TIMEOUT_STARTED_AT] = String(startTime);
}

export function confineToVerifiedRun(launchEnv: Record<string, string>, runDir: string, denied: Iterable<string>) {
	launchEnv[PI_SUBAGENT_SPAWN_BUDGET] = "0";
	launchEnv[PI_SUBAGENT_SPAWNABLE] = "";
	launchEnv[PI_DENY_TOOLS] = childDeniedTools([...launchedDeniedTools(launchEnv), ...denied], 0);
	launchEnv[PI_SUBAGENT_VF_RUN_DIR] = runDir;
}

export function launchAddresses(launchEnv: Readonly<Record<string, string>>) {
	const runUsageFile = launchEnv[PI_SUBAGENT_RUN_USAGE_FILE];

	return {
		parentInbox: launchEnv[PI_SUBAGENT_PARENT_INBOX],
		treeDirectory: launchEnv[PI_SUBAGENT_TREE_DIR],
		runUsageFiles: runUsageFile ? [runUsageFile] : [],
	};
}

function nonBlank(env: ReadableEnv, name: string) {
	return env[name]?.trim() || undefined;
}

export function isSubagentChildEnvironment(env: ReadableEnv = process.env) {
	return [
		PI_SUBAGENT_AGENT,
		PI_SUBAGENT_PARENT_SESSION,
		PI_SUBAGENT_NAME,
		PI_SUBAGENT_SESSION,
		PI_SUBAGENT_SURFACE,
	].some((name) => nonBlank(env, name) !== undefined);
}

export function childSessionFile(env: ReadableEnv = process.env) {
	return env[PI_SUBAGENT_SESSION] || undefined;
}

export function childParentSession(env: ReadableEnv = process.env) {
	return nonBlank(env, PI_SUBAGENT_PARENT_SESSION);
}

export function childLaunchName(env: ReadableEnv = process.env) {
	return env[PI_SUBAGENT_NAME] || undefined;
}

export function childName(env: ReadableEnv = process.env) {
	return childLaunchName(env) ?? "subagent";
}

export function childAgent(env: ReadableEnv = process.env) {
	return env[PI_SUBAGENT_AGENT] || undefined;
}

export function childSurface(env: ReadableEnv = process.env) {
	return env[PI_SUBAGENT_SURFACE] || undefined;
}

export function isInteractiveChild(env: ReadableEnv = process.env) {
	return childSurface(env) !== undefined;
}

export function childAutoExits(env: ReadableEnv = process.env) {
	return env[PI_SUBAGENT_AUTO_EXIT] === "1";
}

export function childOwnsSessionFile(env: ReadableEnv = process.env) {
	return env[PI_SUBAGENT_NO_SESSION] === "1";
}

export function messagingOff(env: ReadableEnv = process.env) {
	return env[PI_SUBAGENT_DISABLE_MESSAGING] === "1";
}

export function observationOff(env: ReadableEnv = process.env) {
	return env[PI_SUBAGENT_DISABLE_OBSERVATION] === "1";
}

export function sessionBashOff(env: ReadableEnv = process.env) {
	return env[PI_SUBAGENT_DISABLE_SESSION_BASH] === "1";
}

export function launchedParentInbox(env: ReadableEnv = process.env) {
	return env[PI_SUBAGENT_PARENT_INBOX] || undefined;
}

export function launchedParent(env: ReadableEnv = process.env) {
	const inbox = launchedParentInbox(env);

	return inbox ? { inbox, agent: env[PI_SUBAGENT_PARENT_AGENT] } : undefined;
}

export function launchedParentPid(env: ReadableEnv = process.env) {
	const value = env[PI_SUBAGENT_PARENT_PID];

	return value !== undefined && /^[1-9]\d*$/.test(value) ? Number(value) : undefined;
}

export function launchedTreeDirectory(env: ReadableEnv = process.env) {
	return messagingOff(env) ? undefined : env[PI_SUBAGENT_TREE_DIR] || undefined;
}

function readMessageRule(env: ReadableEnv, name: string) {
	const value = env[name];

	if (value === undefined) return undefined;

	try {
		return parseMessageRule(value);
	} catch (error) {
		const reason = error instanceof Error ? error.message : String(error);

		throw new Error(`${name} is not a message rule (${JSON.stringify(value)}): ${reason}.`, { cause: error });
	}
}

export function launchedMessageRules(env: ReadableEnv = process.env) {
	return {
		messageTo: readMessageRule(env, PI_SUBAGENT_MESSAGE_TO),
		messageFrom: readMessageRule(env, PI_SUBAGENT_MESSAGE_FROM),
	} satisfies { messageTo: MessageRule | undefined; messageFrom: MessageRule | undefined };
}

const DEFAULT_REPLY_DEADLINE_SECONDS = 600;

const MS_PER_SECOND = 1000;

export function replyDeadlineMs(env: ReadableEnv = process.env) {
	const raw = nonBlank(env, PI_SUBAGENT_REPLY_DEADLINE);

	if (!raw) return DEFAULT_REPLY_DEADLINE_SECONDS * MS_PER_SECOND;
	const seconds = parsePositiveInteger(raw);

	if (seconds === null) {
		throw new Error(
			`${PI_SUBAGENT_REPLY_DEADLINE} must be a positive whole number of seconds, not ${JSON.stringify(raw)}.`,
		);
	}

	return seconds * MS_PER_SECOND;
}

function parseNonNegativeInteger(value: string | undefined) {
	if (value === undefined || !/^\d+$/.test(value.trim())) return null;
	const parsed = Number(value.trim());

	return Number.isSafeInteger(parsed) ? parsed : null;
}

export function parsePositiveInteger(value: string | undefined) {
	return parseNonNegativeInteger(value) || null;
}

function parsePercentThreshold(normalized: string) {
	const match = normalized.match(/^(\d+(?:\.\d+)?)%?$/);

	if (!match) return null;
	const threshold = Math.floor(Number.parseFloat(match[1]));

	return threshold >= 1 && threshold <= 99 ? threshold : null;
}

export const DEFAULT_TIMEOUT_WARN_THRESHOLD = 80;

export function parseTimeoutWarnThreshold(raw: string | undefined) {
	const normalized = raw?.trim().toLowerCase() ?? "";

	return normalized === "true" ? DEFAULT_TIMEOUT_WARN_THRESHOLD : parsePercentThreshold(normalized);
}

export function timeoutWarningOff(raw: string | undefined) {
	return raw?.trim().toLowerCase() === "false";
}

export function parseContextWarnThreshold(raw: string | undefined) {
	return parsePercentThreshold(raw?.trim().toLowerCase() ?? "");
}

const DEFAULT_CONTEXT_WARN_STEP = 5;

export function parseContextWarnStep(raw: string | undefined) {
	return parsePercentThreshold(raw?.trim() ?? "") ?? DEFAULT_CONTEXT_WARN_STEP;
}

export function launchedContextWarning(env: ReadableEnv = process.env) {
	return {
		threshold: parseContextWarnThreshold(env[PI_SUBAGENT_CONTEXT_WARN_THRESHOLD]),
		step: parseContextWarnStep(env[PI_SUBAGENT_CONTEXT_WARN_STEP]),
	};
}

export function launchedIdleTimeout(env: ReadableEnv = process.env) {
	return parsePositiveInteger(env[PI_SUBAGENT_IDLE_TIMEOUT]);
}

export function launchedTimeouts(env: ReadableEnv = process.env) {
	return {
		timeoutSeconds: parsePositiveInteger(env[PI_SUBAGENT_TIMEOUT]),
		idleTimeoutSeconds: launchedIdleTimeout(env),
		warnThreshold: parseTimeoutWarnThreshold(env[PI_SUBAGENT_TIMEOUT_WARN_THRESHOLD]),
		blocksResume: env[PI_SUBAGENT_TIMEOUT_BLOCKS_RESUME] === "1",
	};
}

export function launchedRunStart(env: ReadableEnv = process.env) {
	return parsePositiveInteger(env[PI_SUBAGENT_TIMEOUT_STARTED_AT]);
}

export function requiredRunStart(purpose: string, env: ReadableEnv = process.env) {
	const startedAt = launchedRunStart(env);

	if (startedAt === null) {
		throw new Error(
			`${purpose}: ${PI_SUBAGENT_TIMEOUT_STARTED_AT} must be the run's start in epoch ms when ${PI_SUBAGENT_IDLE_TIMEOUT} is set, not ${JSON.stringify(env[PI_SUBAGENT_TIMEOUT_STARTED_AT])}.`,
		);
	}

	return startedAt;
}

function parseSpawnBudget(value: string | undefined) {
	return value === undefined ? null : (parseNonNegativeInteger(value) ?? 0);
}

function parseSpawnable(value: string | undefined) {
	if (value === undefined) return true satisfies string[] | true;

	if (value.trim() === SPAWNABLE_ANY || value.trim() === "all") return true satisfies string[] | true;

	return commaSeparated(value) satisfies string[] | true;
}

export function launchedSpawnWidth(launched: boolean, env: ReadableEnv = process.env) {
	return parseNonNegativeInteger(
		(launched ? env[PI_SUBAGENT_SPAWN_WIDTH_EFFECTIVE] : undefined) ?? env[PI_SUBAGENT_SPAWN_WIDTH],
	);
}

export function parseSpawnEnv(env: ReadableEnv = process.env) {
	const callerAgent = nonBlank(env, PI_SUBAGENT_AGENT) ?? null;
	const callerSpawnable: string[] | true = parseSpawnable(env[PI_SUBAGENT_SPAWNABLE]);

	return {
		callerAgent,
		callerBudget: parseSpawnBudget(env[PI_SUBAGENT_SPAWN_BUDGET]),
		envDepthCeiling: parseNonNegativeInteger(env[PI_SUBAGENT_SPAWN_DEPTH]),
		envWidthCeiling: launchedSpawnWidth(callerAgent !== null, env),
		callerSpawnable,
	};
}

export function launchedDeniedTools(env: ReadableEnv = process.env) {
	return commaSeparated(env[PI_DENY_TOOLS]);
}

// WARNING: a launch denies the spawning tools by exact name.
export function childMaySpawn(deniedTools: readonly string[]) {
	return !deniedTools.includes(SUBAGENT_TOOL_NAME);
}

export function optedIntoExecCommand(env: ReadableEnv = process.env) {
	return env[PI_SUBAGENT_EXEC_COMMAND] === "1";
}

export function launchedExtensions(env: ReadableEnv = process.env) {
	const extensions = env[PI_SUBAGENT_EXTENSIONS];

	return extensions ? extensions.split(",") : undefined;
}

export function launchedPromptChanges(env: ReadableEnv = process.env) {
	return {
		skillVisibility: nonBlank(env, PI_SUBAGENT_SKILL_VISIBILITY),
		appendSystemPrompt: nonBlank(env, PI_SUBAGENT_APPEND_SYSTEM_PROMPT),
	};
}

export function launchedRunUsageFile(env: ReadableEnv = process.env) {
	return env[PI_SUBAGENT_RUN_USAGE_FILE] || undefined;
}

export function launchedJobLog(env: ReadableEnv = process.env) {
	return { folder: nonBlank(env, PI_SUBAGENT_JOB_LOG_DIR), error: nonBlank(env, PI_SUBAGENT_JOB_LOG_ERROR) };
}

export function launchedCacheRoot(env: ReadableEnv = process.env) {
	return nonBlank(env, PI_SUBAGENT_CACHE_DIR);
}

export function launchedRepositoryRoot(env: ReadableEnv = process.env) {
	return nonBlank(env, PI_SUBAGENT_REPOSITORY_ROOT);
}

export function launchedWorktreeRoot(env: ReadableEnv = process.env) {
	return nonBlank(env, PI_SUBAGENT_WORKTREE_ROOT);
}

export function launchedFolderWorktree(env: ReadableEnv = process.env) {
	const worktreePath = nonBlank(env, PI_SUBAGENT_FOLDER_WORKTREE);
	const recordsFolder = nonBlank(env, PI_SUBAGENT_FOLDER_WORKTREE_RECORDS);

	return worktreePath && recordsFolder ? ({ worktreePath, recordsFolder } satisfies FolderWorktree) : undefined;
}

export function isWorktreeChild(env: ReadableEnv = process.env) {
	return nonBlank(env, PI_SUBAGENT_WORKTREE_PATH) !== undefined;
}

function requiredWorktreeValue(env: ReadableEnv, name: string) {
	const value = nonBlank(env, name);

	if (!value) {
		throw new Error(`${name} is blank while ${PI_SUBAGENT_WORKTREE_PATH} is set; the launch sets every worktree value`);
	}

	return value;
}

export function launchedWorktree(env: ReadableEnv = process.env) {
	return {
		worktreePath: requiredWorktreeValue(env, PI_SUBAGENT_WORKTREE_PATH),
		parentRoot: requiredWorktreeValue(env, PI_SUBAGENT_WORKTREE_PARENT_ROOT),
		recordsFolder: requiredWorktreeValue(env, PI_SUBAGENT_WORKTREE_RECORDS),
		branch: requiredWorktreeValue(env, PI_SUBAGENT_WORKTREE_BRANCH),
	};
}

export function verifiedRunDirectory(env: ReadableEnv = process.env) {
	return nonBlank(env, PI_SUBAGENT_VF_RUN_DIR) && env[PI_SUBAGENT_VF_RUN_DIR];
}
