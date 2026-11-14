import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach } from "node:test";

/**
 * Prefixes of the variables that Pi, this extension, and herdr-core read. The shell that starts the suite (a
 * developer's, or a subagent's with its whole launch environment) must not decide what a test sees, so this
 * module drops every inherited one before any test runs. A suite that needs a value sets it itself.
 */
const INHERITED_ENV_PREFIXES = ["PI_", "HC_"] as const;

for (const key of Object.keys(process.env)) {
	if (INHERITED_ENV_PREFIXES.some((prefix) => key.startsWith(prefix))) delete process.env[key];
}

// Artifacts (launch prompt files, job records, transcript exports) default to `~/.pi/history`; the baseline
// files them in a private root removed when the process exits. The afterEach restore below returns every test to it.
const artifactRoot = mkdtempSync(join(tmpdir(), "pi-subagents-test-artifacts-"));

process.env.PI_ARTIFACT_PROJECT_ROOT = artifactRoot;

process.on("exit", () => {
	rmSync(artifactRoot, { recursive: true, force: true });
});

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
	"PATH",
	"PI_ARTIFACT_PROJECT_ROOT",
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

function snapshotTrackedEnv(): Partial<Record<TrackedEnvKey, string | undefined>> {
	const snapshot: Partial<Record<TrackedEnvKey, string | undefined>> = {};

	for (const key of TRACKED_ENV_KEYS) snapshot[key] = process.env[key];

	return snapshot;
}

const ORIGINAL_ENV = snapshotTrackedEnv();

const ISOLATED_SUBAGENT_ENV_KEYS = [
	// A test run inside a herdr-core terminal must not start children in it; useOnlyFakeHerdrCore sets a fake one.
	"HC_TERMINAL_ID",
	"PI_DENY_TOOLS",
	"PI_SUBAGENT_AUTO_EXIT",
	"PI_SUBAGENT_PARENT_SESSION",
	"PI_SUBAGENT_NAME",
	"PI_SUBAGENT_SESSION",
	"PI_SUBAGENT_SURFACE",
	// A test run inside a worktree child must not launch as one, nor create worktrees by default.
	"PI_SUBAGENT_WORKTREE",
	"PI_SUBAGENT_WORKTREE_DIR",
	"PI_SUBAGENT_WORKTREE_ROOT",
	"PI_SUBAGENT_WORKTREE_PATH",
	"PI_SUBAGENT_WORKTREE_PARENT_ROOT",
	"PI_SUBAGENT_WORKTREE_RECORDS",
	"PI_SUBAGENT_WORKTREE_BRANCH",
	"PI_SUBAGENT_REPOSITORY_ROOT",
] as const;

export function clearIsolatedSubagentEnv(): void {
	for (const key of ISOLATED_SUBAGENT_ENV_KEYS) delete process.env[key];
}

function restoreTrackedEnv(): void {
	for (const key of TRACKED_ENV_KEYS) {
		const value = ORIGINAL_ENV[key];

		if (value === undefined) delete process.env[key];
		else process.env[key] = value;
	}
}

beforeEach(() => {
	clearIsolatedSubagentEnv();
	// A suite's own top-level afterEach runs after the restore below and can delete the root for every later
	// test of the process; without a root, launches file artifacts under ~/.pi/history. A test that wants
	// the default deletes the variable in its own beforeEach, which runs after this one.
	process.env.PI_ARTIFACT_PROJECT_ROOT ??= artifactRoot;
});

afterEach(() => {
	restoreTrackedEnv();
});
