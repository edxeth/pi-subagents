import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach } from "node:test";
import { trackTempRoot } from "./temp-roots.ts";

const INHERITED_ENV_PREFIXES = ["PI_", "HC_", "HERDR_"] as const;

for (const key of Object.keys(process.env)) {
	if (INHERITED_ENV_PREFIXES.some((prefix) => key.startsWith(prefix))) delete process.env[key];
}

const cacheRoot = trackTempRoot(mkdtempSync(join(tmpdir(), "pi-subagents-test-cache-")));

process.env.PI_SUBAGENT_CACHE_DIR = cacheRoot;

const jobLogRoot = trackTempRoot(mkdtempSync(join(tmpdir(), "pi-subagents-test-job-logs-")));

process.env.PI_JOB_LOG_TEMP_ROOT = jobLogRoot;

// WARNING: the developer's ~/.config/herdr-app would make the Herdr app setup check pass or fail by machine.
process.env.HERDR_APP_HOME = join(cacheRoot, "herdr-app-not-installed");

process.env.PI_SUBAGENT_SHELL_READY_DELAY_MS = "0";

const TRACKED_ENV_KEYS = [
	"DEEPSEEK_API_KEY",
	"FAKE_HC_CORE_ENV",
	"FAKE_HC_GET_DELAY_MS",
	"FAKE_HC_GET_NO_PID",
	"FAKE_HC_KILL_EXIT",
	"FAKE_HC_KILL_FAIL",
	"FAKE_HC_KILL_KIND",
	"FAKE_HC_LABELS",
	"FAKE_HC_LOG",
	"FAKE_HC_READ_EXIT",
	"FAKE_HC_READ_FAILURES",
	"FAKE_HC_RUN_DELAY",
	"FAKE_HC_RUN_NAME_TAKEN",
	"FAKE_HC_SEND_EXIT",
	"FAKE_HC_SEND_RUNS",
	"FAKE_HC_SCREEN",
	"FAKE_HC_TERMINALS",
	"HC_TERMINAL_ID",
	"HERDR_APP_HOME",
	"HERDR_ENV",
	"HERDR_PANE_ID",
	"PATH",
	"PI_SUBAGENT_CACHE_DIR",
	"PI_JOB_LOG_TEMP_ROOT",
	"PI_CODING_AGENT_DIR",
	"PI_ORCHESTRATOR_MODE",
	"PI_PACKAGE_DIR",
	"PI_SUBAGENT_AGENT",
	"PI_SUBAGENT_NAME",
	"PI_SUBAGENT_SPAWN_BUDGET",
	"PI_SUBAGENT_SPAWN_DEPTH",
	"PI_SUBAGENT_SPAWN_WIDTH",
	"PI_SUBAGENT_SPAWN_WIDTH_EFFECTIVE",
	"PI_SUBAGENT_SPAWNABLE",
	"PI_SUBAGENT_HERDR_MIN_COLUMNS",
	"PI_SUBAGENT_HERDR_MIN_ROWS",
	"PI_SUBAGENT_HERDR_PLACEMENT",
	"PI_SUBAGENT_LLM_VERIFIER_CANDIDATES",
	"PI_SUBAGENT_LLM_VERIFIER_VENV",
	"PI_SUBAGENT_PI_COMMAND",
	"PI_SUBAGENT_SHELL_READY_DELAY_MS",
	"PI_SUBAGENT_SUPERVISOR_RUNTIME",
	"PI_SUBAGENT_VF_MOCK_VERIFIER",
	"PI_SUBAGENT_VF_RUN_DIR",
	"PI_SUBAGENT_DISABLE_COORDINATOR_ONLY_TURN",
	"PI_SUBAGENT_DISABLE_DURABLE_TURN",
	"PI_SUBAGENT_DISABLE_SESSION_BASH",
	"PI_SUBAGENT_WORKTREE",
	"PI_SUBAGENT_WORKTREE_DIR",
	"PI_SUBAGENT_WORKTREE_ROOT",
	"PI_SUBAGENT_WORKTREE_PATH",
	"PI_SUBAGENT_WORKTREE_PARENT_ROOT",
	"PI_SUBAGENT_WORKTREE_RECORDS",
	"PI_SUBAGENT_WORKTREE_BRANCH",
	"PI_SUBAGENT_REPOSITORY_ROOT",
	"SHELL",
	"TERM_PROGRAM",
] as const;

type TrackedEnvKey = (typeof TRACKED_ENV_KEYS)[number];

function snapshotTrackedEnv() {
	const snapshot: Partial<Record<TrackedEnvKey, string | undefined>> = {};

	for (const key of TRACKED_ENV_KEYS) snapshot[key] = process.env[key];

	return snapshot;
}

const ORIGINAL_ENV = snapshotTrackedEnv();

const ISOLATED_SUBAGENT_ENV_KEYS = [
	"HC_TERMINAL_ID",
	"PI_DENY_TOOLS",
	"PI_SUBAGENT_AUTO_EXIT",
	"PI_SUBAGENT_PARENT_SESSION",
	"PI_SUBAGENT_NAME",
	"PI_SUBAGENT_SESSION",
	"PI_SUBAGENT_JOB_LOG_DIR",
	"PI_SUBAGENT_JOB_LOG_ERROR",
	"PI_SUBAGENT_SURFACE",
	"PI_SUBAGENT_WORKTREE",
	"PI_SUBAGENT_WORKTREE_DIR",
	"PI_SUBAGENT_WORKTREE_ROOT",
	"PI_SUBAGENT_WORKTREE_PATH",
	"PI_SUBAGENT_WORKTREE_PARENT_ROOT",
	"PI_SUBAGENT_WORKTREE_RECORDS",
	"PI_SUBAGENT_WORKTREE_BRANCH",
	"PI_SUBAGENT_REPOSITORY_ROOT",
] as const;

// WARNING: a process a test starts keeps PI_SUBAGENT_CACHE_DIR, or it files its cache under the developer's ~/.pi/agent.
export function envWithoutSubagentIdentity(env: NodeJS.ProcessEnv = process.env) {
	return Object.fromEntries(
		Object.entries(env).filter(([key]) => !key.startsWith("PI_SUBAGENT_") || key === "PI_SUBAGENT_CACHE_DIR"),
	);
}

export function clearIsolatedSubagentEnv() {
	for (const key of ISOLATED_SUBAGENT_ENV_KEYS) delete process.env[key];
}

function restoreTrackedEnv() {
	for (const key of TRACKED_ENV_KEYS) {
		const value = ORIGINAL_ENV[key];

		if (value === undefined) delete process.env[key];
		else process.env[key] = value;
	}
}

beforeEach(() => {
	clearIsolatedSubagentEnv();
	process.env.PI_SUBAGENT_CACHE_DIR ??= cacheRoot;
	process.env.PI_JOB_LOG_TEMP_ROOT ??= jobLogRoot;
});

afterEach(() => {
	restoreTrackedEnv();
});
