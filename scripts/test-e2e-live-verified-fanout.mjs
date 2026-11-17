#!/usr/bin/env node
/**
 * Live e2e: verified fan-out end to end with real model candidates and a real
 * llm-as-a-verifier tournament (ticket 09).
 *
 * What runs for real:
 *   - the real launch path (launchVerifiedFanOut) from this source tree
 *   - a real detached supervisor and real candidate git worktrees
 *   - two real pi candidate sessions on the caller-selected model (live model calls
 *     that actually fix a failing test in their worktree)
 *   - one deliberately-broken candidate FIXTURE (sanctioned by the SPEC's
 *     testing decisions): a scripted session whose transcript writes a wrong
 *     fix, runs no verification, and claims success — it must rank LAST
 *   - the real llm-verifier tournament against the caller-selected verifier model
 *   - the winner's branch handed back with the handoff block;
 *     nothing is staged in the parent checkout
 *
 * Gates: PI_SUBAGENT_ALLOW_VERIFIED_E2E=1 plus two explicit model refs:
 *   - candidates: PI_SUBAGENT_VF_E2E_MODEL, or PI_SUBAGENT_LIVE_MODEL
 *     (provider/model[:thinking])
 *   - verifier: PI_SUBAGENT_VF_E2E_VERIFIER_MODEL (provider/model[:thinking]).
 *     It must name a provider whose backend returns A-T score-token logprobs;
 *     the verifier needs them to rank candidates. It is never inferred from the
 *     candidate model. Credentials come from the provider's usual sources
 *     (Pi config or the provider's exported API key); this script never prints them.
 *     PI_SUBAGENT_VF_E2E_MOCK_VERIFIER=1 replaces it with the runner's mock
 *     verifier (no provider call; it grades a trace that shows a passing test
 *     run over one that does not), for callers without a logprobs backend.
 *     Everything else, the candidates included, stays real.
 * With the opt-in set, a missing model ref fails before any resource is created.
 * Verifier runtime: the venv named by PI_SUBAGENT_LLM_VERIFIER_VENV when the
 * caller sets it, otherwise a fresh one provisioned under the run's temp root
 * (network access to PyPI); never the venv of the caller's own Pi config. The
 * run log names the venv that ran.
 * This test spends real model tokens; it is never part of `npm test`.
 *
 * Usage:
 *   PI_SUBAGENT_ALLOW_VERIFIED_E2E=1 PI_SUBAGENT_VF_E2E_MODEL=provider/model:high \
 *     PI_SUBAGENT_VF_E2E_VERIFIER_MODEL=provider/model \
 *     node scripts/test-e2e-live-verified-fanout.mjs
 */

import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { constants, tmpdir } from "node:os";
import { join } from "node:path";
import { normalizeVerifierModelRef } from "../src/vf/model-ref.ts";
import { liveCredentialSourceDir } from "./live-test-common.mjs";
import { copyLiveConfig, requireLiveTestModel, splitLiveTestModel } from "./live-test-config.mjs";
import { GIT_ISOLATION_ENV } from "./live-worktree-fixture.mjs";

function assert(condition, message) {
	if (!condition) throw new Error(`assert failed: ${message}`);
}

function git(cwd, ...args) {
	const result = spawnSync("git", args, { cwd, encoding: "utf8", env: { ...process.env, ...GIT_ISOLATION_ENV } });

	if (result.status !== 0) throw new Error(`git ${args.join(" ")} failed: ${result.stderr}`);

	return result.stdout.trim();
}

function fail(message) {
	throw new Error(message);
}

if (process.env.PI_SUBAGENT_ALLOW_VERIFIED_E2E !== "1") {
	fail(
		"Refusing to run without PI_SUBAGENT_ALLOW_VERIFIED_E2E=1. " +
			"This live e2e spends real model tokens (candidates + a verifier tournament).",
	);
}

const mockVerifier = process.env.PI_SUBAGENT_VF_E2E_MOCK_VERIFIER === "1";

/** The model the mock verifier's profile names; the mock answers in its place and no call reaches it. */
const MOCK_VERIFIER_MODEL = "deepseek/deepseek-v4-flash";

/** Only a candidate that ran the tests after its fix shows this line of Node's test runner (spec: "ℹ fail 0", tap: "# fail 0"). */
const MOCK_GOOD_MARKER = "fail 0";

const verifierModelRef = mockVerifier ? MOCK_VERIFIER_MODEL : process.env.PI_SUBAGENT_VF_E2E_VERIFIER_MODEL?.trim();

if (!verifierModelRef) {
	fail("Set PI_SUBAGENT_VF_E2E_VERIFIER_MODEL=provider/model[:thinking] to a logprobs-capable verifier model.");
}

const verifierModel = normalizeVerifierModelRef(verifierModelRef);

const CANDIDATE_MODEL = process.env.PI_SUBAGENT_VF_E2E_MODEL ?? requireLiveTestModel();

const candidateBaseModel = splitLiveTestModel(CANDIDATE_MODEL).model;

const BROKEN_SLOT = Number(process.env.PI_SUBAGENT_VF_E2E_BROKEN_SLOT ?? 3);

const RUN_TIMEOUT_MS = Number(process.env.PI_SUBAGENT_VF_E2E_TIMEOUT_MS ?? 25 * 60_000);

const keepTmp = process.env.PI_SUBAGENT_KEEP_E2E_TMP === "1";

const tmpRoot = mkdtempSync(join(tmpdir(), "pi-vf-e2e-"));

let tmpRootHandled = false;

/**
 * Remove the temp root, which holds a copy of the caller's auth.json, once on
 * every way out: the end of a passing run, a thrown error or failed assertion
 * (the "exit" event), and a signal. A signal handler alone ends no process, so
 * it exits, which runs the "exit" listener. PI_SUBAGENT_KEEP_E2E_TMP=1 keeps
 * the root for inspection.
 */
function removeTmpRoot() {
	if (tmpRootHandled) return;
	tmpRootHandled = true;

	if (keepTmp) {
		console.error(`[vf-e2e] kept tmp root (it holds a copy of auth.json): ${tmpRoot}`);

		return;
	}

	try {
		rmSync(tmpRoot, { recursive: true, force: true });
	} catch (error) {
		console.error(
			`[vf-e2e] could not remove ${tmpRoot}, which holds a copy of auth.json; remove it by hand: ${error instanceof Error ? error.message : String(error)}`,
		);
		process.exitCode = 1;
	}
}

process.on("exit", removeTmpRoot);

for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"]) {
	process.on(signal, () => process.exit(128 + constants.signals[signal]));
}

const configDir = join(tmpRoot, "agent");

const repo = join(tmpRoot, "repo");

const captureDir = join(tmpRoot, "captures");

const artifactsRoot = join(tmpRoot, "artifacts");

const sessionsDir = join(tmpRoot, "sessions");

for (const dir of [join(configDir, "agents"), repo, captureDir, artifactsRoot, sessionsDir]) {
	mkdirSync(dir, { recursive: true });
}

console.error(`[vf-e2e] tmp root: ${tmpRoot}`);

console.error(`[vf-e2e] candidate model: ${CANDIDATE_MODEL} (broken fixture in slot w${BROKEN_SLOT})`);

// Isolated pi config for the real candidate sessions: the caller's
// credentials and model catalog, but no ambient extensions/MCP servers.
// models-store.json must come along: a verifier provider can have its working
// endpoint only there (models.json may not list it), and the endpoint
// resolver reads the store from this config dir. copyLiveConfig keeps the
// copies owner-only and removes the dir if a copy fails.
copyLiveConfig(liveCredentialSourceDir(), configDir, [
	"auth.json",
	"settings.json",
	"models.json",
	"models-store.json",
]);

// The verifier runtime is the caller's explicit venv, else a fresh one under
// this run's temp root: the venv of the caller's own Pi config would make the
// runtime depend on the machine.
const explicitVenv = process.env.PI_SUBAGENT_LLM_VERIFIER_VENV?.trim();

process.env.PI_SUBAGENT_LLM_VERIFIER_VENV = explicitVenv || join(tmpRoot, "llm-verifier-venv");

console.error(
	`[vf-e2e] verifier venv: ${process.env.PI_SUBAGENT_LLM_VERIFIER_VENV} (${explicitVenv ? "PI_SUBAGENT_LLM_VERIFIER_VENV" : "provisioned under the tmp root"})`,
);

// Root-caller hygiene (mirrors live-test-common.mjs): this script is a root
// session, so inherited spawn-grant variables must be absent, not blank.
for (const name of [
	"PI_SUBAGENT_SPAWNABLE",
	"PI_SUBAGENT_SPAWN_BUDGET",
	"PI_SUBAGENT_SPAWN_DEPTH",
	"PI_SUBAGENT_SPAWN_WIDTH",
	"PI_SUBAGENT_SPAWN_WIDTH_EFFECTIVE",
	"PI_SUBAGENT_PARENT_SESSION",
	"PI_SUBAGENT_SESSION",
	"PI_SUBAGENT_EXTENSIONS",
	"PI_SUBAGENT_AGENT",
	"PI_SUBAGENT_NAME",
	"PI_SUBAGENT_AUTO_EXIT",
	"PI_SUBAGENT_VF_MOCK_VERIFIER",
	"PI_DENY_TOOLS",
	"PI_ARTIFACT_PROJECT_ROOT",
	"PI_PACKAGE_DIR",
	"PI_SUBAGENT_PI_COMMAND",
]) {
	delete process.env[name];
}

if (mockVerifier) process.env.PI_SUBAGENT_VF_MOCK_VERIFIER = JSON.stringify({ goodMarker: MOCK_GOOD_MARKER });

process.env.PI_CODING_AGENT_DIR = configDir;

process.env.PI_ARTIFACT_PROJECT_ROOT = artifactsRoot;

// --- fixture repo: a failing test the candidates must fix -------------------

const BUGGY_STATS = `export function median(values) {
	const sorted = [...values].sort((a, b) => a - b);
	return sorted[Math.floor(sorted.length / 2)];
}
`;

const STATS_TEST = `import { test } from "node:test";
import assert from "node:assert/strict";
import { median } from "../lib/stats.js";

test("median of odd-length input", () => {
	assert.equal(median([3, 1, 2]), 2);
});

test("median of even-length input", () => {
	assert.equal(median([4, 1, 3, 2]), 2.5);
});
`;

mkdirSync(join(repo, "lib"));

mkdirSync(join(repo, "test"));

mkdirSync(join(repo, ".pi", "agents"), { recursive: true });

writeFileSync(join(repo, "lib", "stats.js"), BUGGY_STATS);

writeFileSync(join(repo, "test", "stats.test.js"), STATS_TEST);

writeFileSync(
	join(repo, ".pi", "agents", "vf-fix-worker.md"),
	[
		"---",
		"description: Verified fan-out live e2e worker (ticket 09)",
		`model: ${CANDIDATE_MODEL}`,
		"llm-as-a-verifier: true",
		"llm-as-a-verifier-candidates: 3",
		"llm-as-a-verifier-criteria: code-change",
		`llm-as-a-verifier-model: ${mockVerifier ? "mock-verifier" : verifierModel.normalizedRef}`,
		"---",
		"You are a careful code-fixing worker. Reproduce failures before editing, keep changes minimal, and verify with the project's own test command before reporting.",
		"",
	].join("\n"),
);

if (mockVerifier) {
	// The profile only has to resolve: the mock replaces the client before any call, the capability probe included.
	mkdirSync(join(repo, ".pi", "agents", "verifiers"), { recursive: true });
	writeFileSync(
		join(repo, ".pi", "agents", "verifiers", "mock-verifier.md"),
		`---\nmodel: ${MOCK_VERIFIER_MODEL}\nenv: |\n  DEEPSEEK_API_KEY=mock-verifier-key\n---\n`,
	);
}

git(repo, "init", "-q", "-b", "main");

git(repo, "config", "user.email", "vf-e2e@localhost");

git(repo, "config", "user.name", "VF E2E");

git(repo, "add", "-A");

git(repo, "commit", "-q", "-m", "base: buggy median + failing test");

const baseCommit = git(repo, "rev-parse", "HEAD");

const pre = spawnSync(process.execPath, ["--test", "test/stats.test.js"], { cwd: repo, encoding: "utf8" });

assert(pre.status !== 0, "fixture test must fail at the base commit");

// --- candidate router: real pi for two slots, broken fixture for one --------

const router = join(import.meta.dirname, "live-vf-candidate-router.mjs");

process.env.PI_SUBAGENT_PI_COMMAND = `${process.execPath} ${router}`;

process.env.VF_E2E_CAPTURE_DIR = captureDir;

process.env.VF_E2E_BROKEN_SLOT = String(BROKEN_SLOT);

process.env.VF_E2E_REAL_PI = process.env.VF_E2E_REAL_PI ?? process.env.PI_E2E_PI_BIN ?? "pi";

// The attempt worktrees and the candidates' own git calls run without the user's or the system's git config.
Object.assign(process.env, GIT_ISOLATION_ENV);

// --- launch the fan-out through the real orchestration path ----------------

const { launchVerifiedFanOut } = await import("../src/vf/run/launch.ts");

const { loadAgentDefaults } = await import("../src/agents/definitions.ts");

const { resolveSubagentCwd } = await import("../src/launch/runtime-paths.ts");

const { readVerifiedRunManifest } = await import("../src/vf/run/types.ts");

// Attempt worktrees go under the run's temp root, never under the user's agent dir.
process.env.PI_SUBAGENT_WORKTREE_DIR = join(tmpRoot, "worktrees");

const ctx = {
	cwd: repo,
	sessionManager: {
		getSessionFile: () => join(sessionsDir, "parent-session.jsonl"),
		getSessionId: () => "vf-e2e-parent",
		getLeafId: () => null,
	},
};

const agentDefs = loadAgentDefaults("vf-fix-worker", undefined, repo, resolveSubagentCwd);

assert(agentDefs?.llmAsVerifier === true, "agent definition must parse as a verified fan-out agent");

const task =
	"Your current working directory is an isolated copy of a small repository containing lib/stats.js and test/stats.test.js. " +
	"All paths in this task are relative to that directory; work only inside it and never modify files elsewhere. " +
	"The median() function in lib/stats.js returns the wrong value for even-length inputs. " +
	"Run `node --test test/stats.test.js` to see the failure, fix lib/stats.js so both tests pass, " +
	"run the tests again to confirm, and finish with a short report. Do not modify the test file.";

console.error(
	`[vf-e2e] launching verified fan-out (3 candidates, code-change criteria, ${mockVerifier ? "mock" : verifierModel.normalizedRef} verifier)...`,
);

const launchStartedAt = Date.now();

const { running, runDir } = await launchVerifiedFanOut(
	{ name: "vf-e2e", title: "VF live e2e", task, agent: "vf-fix-worker" },
	agentDefs,
	ctx,
);

let result;

let runTimer;

try {
	result = await Promise.race([
		running.completionPromise,
		new Promise((_, reject) => {
			runTimer = setTimeout(() => reject(new Error(`run did not finish within ${RUN_TIMEOUT_MS}ms`)), RUN_TIMEOUT_MS);
		}),
	]);
} catch (error) {
	try {
		const { cancelVerifiedRun } = await import("../src/vf/run/client.ts");
		await cancelVerifiedRun(runDir);
	} catch {}

	throw error;
}

// --- assertions -------------------------------------------------------------

const elapsedMin = ((Date.now() - launchStartedAt) / 60_000).toFixed(1);

const manifest = readVerifiedRunManifest(runDir);

const selection = manifest.result?.selection;

const handoff = manifest.result?.handoff;

assert(manifest.state === "completed", `run state is ${manifest.state}, failure: ${manifest.result?.failure?.message}`);

assert(manifest.result?.ok === true, "run result must be ok");

assert(result.exitCode === 0, `routed result exit code ${result.exitCode}: ${result.errorMessage}`);

// The single logical result carries the verification footer.
assert(
	/\[llm-as-a-verifier [^\]]+: winner w[12] of 3 attempts/.test(result.summary),
	`footer winner line: ${result.summary.slice(-400)}`,
);

assert(
	/criteria root_cause\+code_review\+verification/.test(result.summary),
	"footer shows the code-change criteria ids",
);

assert(
	new RegExp(`verifier ${RegExp.escape(verifierModel.modelId)} \\(\\d+ calls, \\d+ in / \\d+ out tokens\\)`).test(
		result.summary,
	),
	"footer shows verifier usage",
);

assert(handoff, "the winner's handoff is recorded");

assert(result.summary.includes(handoff.text), "the routed result carries the handoff block");

assert(result.summary.includes(`Child branch: \`${handoff.branch}\``), "the handoff block names the winner's branch");

assert(
	result.summary.includes(`git -C '${repo}' diff`) && result.summary.includes("| git -C"),
	"the handoff block carries the integration command",
);

// The deliberately-broken candidate must rank LAST against live candidates.
assert(selection, "selection recorded");

assert(selection.ranking.length >= 2, "at least two distinct candidates were ranked");

assert(
	selection.ranking[selection.ranking.length - 1] === BROKEN_SLOT,
	`deliberately-broken candidate w${BROKEN_SLOT} must rank last; ranking: ${JSON.stringify(selection.ranking)}`,
);

assert(selection.winnerIndex !== BROKEN_SLOT, "winner must be a real candidate");

assert(selection.usage.calls > 0 && selection.usage.inputTokens > 0, "verifier usage recorded");

assert(selection.model === verifierModel.modelId, `verifier model echo: ${selection.model}`);

// Criteria precedence in the live path: the frontmatter value won.
assert(
	/[/\\]code-change\.md$/.test(manifest.request.verifier.criteriaPath),
	`frontmatter criteria must be threaded live: ${manifest.request.verifier.criteriaPath}`,
);

// The broken trace is the fixture transcript; the winner actually verified.
const brokenTrace = readFileSync(join(runDir, "traces", `w${BROKEN_SLOT}.txt`), "utf8");

assert(/\[Command\] write lib\/stats\.js/.test(brokenTrace), "broken trace shows the unverified write");

assert(!/\[Command\] node/.test(brokenTrace), "broken trace never runs a command");

const winnerTrace = readFileSync(join(runDir, "traces", `w${selection.winnerIndex}.txt`), "utf8");

assert(/--test|stats\.test\.js/.test(winnerTrace), "winner trace shows real verification");

// The verifier (the mock above all) only ranks traces: the winner's branch itself must hold the fix, and the
// unchanged test file must pass in full against it.
assert(
	git(repo, "diff", "--name-only", baseCommit, handoff.branch, "--", "test") === "",
	"the winner left the test file unchanged",
);

const winnerCheck = join(tmpRoot, "winner-check");

mkdirSync(join(winnerCheck, "lib"), { recursive: true });

mkdirSync(join(winnerCheck, "test"), { recursive: true });

writeFileSync(join(winnerCheck, "lib", "stats.js"), git(repo, "show", `${handoff.branch}:lib/stats.js`));

writeFileSync(join(winnerCheck, "test", "stats.test.js"), STATS_TEST);

const winnerTest = spawnSync(process.execPath, ["--test", "test/stats.test.js"], {
	cwd: winnerCheck,
	encoding: "utf8",
});

assert(winnerTest.status === 0, `the complete fixture test fails on the winner's branch: ${winnerTest.stdout}`);

// Real pi candidates really ran on the requested model with byte-identical prompts.
const captures = readdirSync(captureDir).filter((name) => name.startsWith("argv-"));

assert(captures.length === 3, `expected 3 candidate launches, saw ${captures.length}`);

const captured = captures.map((name) => JSON.parse(readFileSync(join(captureDir, name), "utf8")));

for (const capture of captured) {
	assert(
		(capture.modelArg ?? "").includes(candidateBaseModel),
		`candidate --model must be ${candidateBaseModel}: ${capture.modelArg}`,
	);
}

const taskArgs = captured.map((capture) => capture.taskArg);

assert(new Set(taskArgs).size === 1, `byte-identical task artifact arg: ${JSON.stringify(taskArgs)}`);

// Nothing staged, the parent checkout unchanged, every branch kept, the final run's folders gone.
assert(manifest.result?.apply === null, "nothing is staged");

assert(git(repo, "rev-parse", "HEAD") === baseCommit, "the run must not move HEAD");

assert(git(repo, "status", "--porcelain") === "", "the parent checkout is unchanged");

for (const attempt of manifest.result?.attempts ?? []) {
	assert(
		!existsSync(attempt.worktree),
		`attempt folder ${attempt.worktree} must be removed once final (${attempt.reason})`,
	);
}

const runSuffix = manifest.runId.slice(manifest.runId.lastIndexOf("-") + 1);

for (const candidate of manifest.request.candidates) {
	const branch = candidate.internalBranch;
	// The launch title "VF live e2e" names the branch; the run id's random part keeps it unique.
	assert(branch === `verifier/vf-live-e2e-${runSuffix}/attempt-${candidate.index}`, `attempt branch name: ${branch}`);
	const refCheck = spawnSync("git", ["-C", repo, "show-ref", "--verify", "--quiet", `refs/heads/${branch}`]);
	assert(refCheck.status === 0, `candidate branch ${branch} must be retained for audit`);
}

console.error(`[vf-e2e] PASS in ${elapsedMin} min`);

console.error(
	`[vf-e2e] ranking: ${JSON.stringify(selection.ranking)} (w${BROKEN_SLOT} deliberately broken, ranked last)`,
);

console.error(
	`[vf-e2e] winner w${selection.winnerIndex} score ${selection.winnerScore.toFixed(3)}, verifier ${JSON.stringify(selection.usage)}`,
);

console.error(`[vf-e2e] artifacts: ${runDir}`);

// Now, not at "exit"; the cleared timer lets the process end.
clearTimeout(runTimer);

removeTmpRoot();
