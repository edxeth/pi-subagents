import { spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { JsonObject } from "../../src/session/session-json.ts";
import { getPackagedCriteriaDir } from "../../src/vf/criteria.ts";
import { newRunId } from "../../src/vf/supervisor/run-client.ts";
import {
	createAttemptWorktrees,
	describeAttemptSource,
	handOverAttemptClaims,
	planAttempts,
	takeAttemptLaunchSnapshot,
} from "../../src/vf/run/attempt-provision.ts";
import type { VerifiedAttemptCapture } from "../../src/vf/run/attempt-types.ts";
import { startVerifiedRun, verifiedRunDirFor } from "../../src/vf/run/client.ts";
import {
	isTerminalRunState,
	readVerifiedRunManifest,
	type VerifiedCandidateSpec,
	type VerifiedRunManifest,
} from "../../src/vf/run/types.ts";
import { pointAtFakeVerifierRuntime } from "./fake-verifier-runtime.ts";
import { createTestDir, sleep, writeExecutable } from "./fixtures.ts";

/**
 * Shared fixture harness for verified fan-out supervisor tests: a git repo,
 * a fake `pi` candidate that writes real session JSONL, and a supervised-run
 * builder that provisions the attempt worktrees the way the launch does
 * (`src/vf/run/attempt-provision.ts`) and talks to the REAL detached
 * supervisor and the REAL ticket-05 bridge (mock verifier backend; no live
 * API key) over the fake verifier runtime of `fake-verifier-runtime.ts`, so
 * no run needs Python, network, or the developer's managed venv.
 */

const FAKE_PI = `
import { execFileSync } from "node:child_process";
import { appendFileSync, mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

const session = process.env.PI_SUBAGENT_SESSION ?? "";
const captureDir = process.env.TEST_CAPTURE_DIR ?? "";
const markerMap = process.env.TEST_MARKER_MAP ? JSON.parse(process.env.TEST_MARKER_MAP) : {};
let branch = "";
try {
	branch = execFileSync("git", ["symbolic-ref", "--short", "HEAD"], { encoding: "utf8" }).trim();
} catch {
	branch = "";
}
// An attempt runs on verifier/<slug>-<suffix>/attempt-<i>; the slot picks its marker.
const slot = /\\/attempt-(\\d+)$/.exec(branch);
const marker = process.env.TEST_MARKER ?? (slot ? markerMap[slot[1]] ?? "" : "");
const before = Number(process.env.TEST_DELAY_BEFORE_MS ?? "0");
const after = Number(process.env.TEST_DELAY_AFTER_MS ?? "0");

if (captureDir) {
	writeFileSync(
		join(captureDir, \`argv-\${process.pid}.json\`),
		JSON.stringify(
			{
				argv: process.argv,
				marker,
				cwd: process.cwd(),
				portOffset: process.env.PORT_OFFSET ?? "",
				session,
				denyTools: process.env.PI_DENY_TOOLS ?? "",
				spawnBudget: process.env.PI_SUBAGENT_SPAWN_BUDGET ?? "",
				worktreeEnv: Object.fromEntries(
					[
						"PI_SUBAGENT_WORKTREE_ROOT",
						"PI_SUBAGENT_WORKTREE_PATH",
						"PI_SUBAGENT_WORKTREE_PARENT_ROOT",
						"PI_SUBAGENT_WORKTREE_RECORDS",
						"PI_SUBAGENT_WORKTREE_BRANCH",
						"PI_SUBAGENT_REPOSITORY_ROOT",
					].map((key) => [key, process.env[key] ?? null]),
				),
			},
			null,
			2,
		),
	);
}
if (before > 0) await new Promise((resolve) => setTimeout(resolve, before));
if (session) {
	mkdirSync(dirname(session), { recursive: true });
	const e = (id, parentId, message) =>
		JSON.stringify({ type: "message", id, parentId, timestamp: "2026-08-22T00:00:00Z", message });
	appendFileSync(
		session,
		[
			e("m1", null, { role: "user", content: [{ type: "text", text: "candidate task prompt" }] }),
			e("m2", "m1", { role: "assistant", content: [{ type: "text", text: \`working; marker \${marker}\` }] }),
			e("m3", "m2", {
				role: "assistant",
				content: [{ type: "text", text: \`Final report for \${marker || "none"}: completed the task with tests passing.\` }],
			}),
		]
			.map((line) => line + "\\n")
			.join(""),
	);
}
if (process.env.TEST_CHANGE) writeFileSync("change.txt", process.env.TEST_CHANGE + "\\n");
if (after > 0) await new Promise((resolve) => setTimeout(resolve, after));
process.exit(Number(process.env.TEST_EXIT_CODE ?? "0"));
`;

/** An empty config home, so a fixture `git` never reads the developer's `~/.config/git` (excludes, attributes, config). */
let fixtureConfigHome: string | undefined;

/** Run a fixture `git` command without the developer's global or system configuration (signing, hooks, excludes). */
export function gitRun(cwd: string, ...args: string[]): string {
	fixtureConfigHome ??= createTestDir();

	const result = spawnSync("git", args, {
		cwd,
		encoding: "utf8",
		env: {
			...process.env,
			GIT_CONFIG_GLOBAL: "/dev/null",
			GIT_CONFIG_NOSYSTEM: "1",
			XDG_CONFIG_HOME: fixtureConfigHome,
		},
	});

	if (result.status !== 0) throw new Error(`git ${args.join(" ")} failed: ${result.stderr}`);

	return result.stdout.trim();
}

export interface VerifiedRunRepoFixture {
	repo: string;
	parent: string;
	fakePi: string;
	captureDir: string;
}

export function setupVerifiedRunFixture(): VerifiedRunRepoFixture {
	const parent = createTestDir();
	const repo = join(parent, "repo");
	mkdirSync(repo, { recursive: true });
	gitRun(repo, "init", "-q", "-b", "main");
	gitRun(repo, "config", "user.email", "test@localhost");
	gitRun(repo, "config", "user.name", "Test");
	writeFileSync(join(repo, "README.md"), "# test repo\n", "utf8");
	gitRun(repo, "add", "-A");
	gitRun(repo, "commit", "-q", "-m", "base");
	const captureDir = join(parent, "captures");
	mkdirSync(captureDir, { recursive: true });
	const fakePi = writeExecutable(parent, "fake-pi.mjs", `#!/usr/bin/env node\n${FAKE_PI}`);
	chmodSync(fakePi, 0o755);
	// Attempt worktrees go next to the repository, never under the developer's agent dir; test/support/env.ts restores the variable.
	process.env.PI_SUBAGENT_WORKTREE_DIR = join(parent, "worktrees");
	// The supervisor this fixture's runs spawn inherits the fake verifier runtime; test/support/env.ts restores the variable.
	pointAtFakeVerifierRuntime();

	return { repo, parent, fakePi, captureDir };
}

export interface CandidateFixture {
	marker: string;
	exitCode?: number;
	beforeMs?: number;
	afterMs?: number;
	change?: string;
}

export interface SupervisedRunHandle {
	runDir: string;
	runId: string;
}

/**
 * Start a run on real attempt worktrees: one launch snapshot of `repo`, the
 * attempts created and claimed as the launch does, the run record written,
 * the supervisor spawned, and the claims handed over to it.
 */
export async function buildSupervisedRun(
	repo: string,
	fakePi: string,
	captureDir: string,
	candidates: CandidateFixture[],
	options: {
		baseDir?: string;
		/** Merged over the default verifier block (mock config, model, criteria). */
		verifier?: Partial<VerifiedRunManifest["request"]["verifier"]>;
		/** Recipient identity frozen at launch; defaults keep legacy behavior. */
		parentSessionId?: string | null;
		authorizedRecipients?: string[];
	} = {},
): Promise<SupervisedRunHandle> {
	const baseDir = options.baseDir ?? createTestDir();
	const runId = newRunId();
	const sessionDir = join(baseDir, "sessions");
	mkdirSync(sessionDir, { recursive: true });
	const checkout = await describeAttemptSource(repo);
	const snapshot = await takeAttemptLaunchSnapshot(checkout);

	const attempts = await planAttempts(
		snapshot.launchSnapshot,
		{ id: runId, title: "VF test run" },
		sessionDir,
		candidates.length,
	);

	const request = {
		kind: "verified-fanout" as const,
		name: "vf-test",
		title: "VF test run",
		piCommand: process.execPath,
		piCommandArgs: [],
		taskArtifact: join(baseDir, "task.md"),
		taskPrompt: "candidate task prompt",
		sourceRepo: checkout.topLevel,
		baseCommit: snapshot.head,
		launchSnapshot: snapshot.launchSnapshot,
		agent: "tester",
		candidateCount: candidates.length,
		candidates: candidates.map((candidate, i) => {
			const attempt = attempts[i];

			const env: VerifiedCandidateSpec["env"] = {
				PI_SUBAGENT_SESSION: attempt.sessionFile,
				TEST_CAPTURE_DIR: captureDir,
				TEST_MARKER: candidate.marker,
				TEST_EXIT_CODE: String(candidate.exitCode ?? 0),
				TEST_DELAY_BEFORE_MS: String(candidate.beforeMs ?? 0),
			};

			if (candidate.change) env.TEST_CHANGE = candidate.change;

			return {
				index: attempt.index,
				sessionFile: attempt.sessionFile,
				worktree: attempt.worktreePath,
				internalBranch: attempt.branch,
				childId: attempt.childId,
				recordsFolder: attempt.recordsFolder,
				args: [fakePi],
				env,
				launchEntryCount: 0,
			};
		}),
		verifier: {
			model: "deepseek-v4-flash",
			thinking: null,
			env: {},
			criteriaPath: join(getPackagedCriteriaDir(), "generic.md"),
			mockVerifier: { goodMarker: "VF-GOOD", midMarker: "VF-MID" },
			...options.verifier,
		},
		env: {
			PATH: process.env.PATH ?? "",
			HOME: process.env.HOME ?? "",
		},
		parentSessionId: options.parentSessionId ?? null,
		authorizedRecipients: options.authorizedRecipients,
		createdAt: new Date().toISOString(),
	};

	const provisioned = await createAttemptWorktrees({
		checkout,
		snapshot: snapshot.launchSnapshot,
		attempts,
		agent: "tester",
		owner: { runId, runDir: verifiedRunDirFor(baseDir, runId) },
		sessionId: "test-parent-session",
	});

	const started = startVerifiedRun({ baseDir, runId, request });

	await handOverAttemptClaims(provisioned, runId, started.supervisorPid);

	return { runDir: started.runDir, runId };
}

const LEGACY_MANIFEST_TIME = "2026-08-22T00:00:00.000Z";

/**
 * A completed run manifest as an older writer stored it on disk — the stored
 * bytes, not the current interface. `era: 2` reproduces the version-2 writer
 * through ticket 08 (main commit 264ae068): no request.piCommandArgs (its
 * candidates spawned with the bare piCommand) and no recipient freezing, so
 * the recorded origin is the only authorized recipient. `era: 3` adds the
 * fields later writers gained without a version bump. `usage` is verbatim:
 * the verifier bridge has only ever been required to echo usage.calls, so
 * writers can store a selection whose token counts are absent.
 */
export function storedLegacyManifest(
	runId: string,
	era: 2 | 3,
	usage: JsonObject,
	requestOverrides: JsonObject = {},
): JsonObject {
	const request: JsonObject = {
		kind: "verified-fanout",
		name: "vf-test",
		title: "VF legacy run",
		piCommand: "pi",
		taskArtifact: "task.md",
		taskPrompt: "candidate task prompt",
		sourceRepo: "/repo",
		baseCommit: "base",
		agent: "tester",
		candidateCount: 2,
		candidates: [
			{
				index: 1,
				sessionFile: "/s1.jsonl",
				worktree: "/w1",
				internalBranch: "vf-1",
				args: [],
				env: {},
				launchEntryCount: 0,
			},
			{
				index: 2,
				sessionFile: "/s2.jsonl",
				worktree: "/w2",
				internalBranch: "vf-2",
				args: [],
				env: {},
				launchEntryCount: 0,
			},
		],
		verifier: { model: "deepseek-v4-flash", thinking: null, env: {}, criteriaPath: "/criteria.md" },
		env: {},
		parentSessionId: "session-origin",
		createdAt: LEGACY_MANIFEST_TIME,
	};

	if (era === 3) {
		request.piCommandArgs = [];
		request.authorizedRecipients = ["session-origin"];
	}

	Object.assign(request, requestOverrides);

	return {
		version: era,
		runId,
		createdAt: LEGACY_MANIFEST_TIME,
		updatedAt: LEGACY_MANIFEST_TIME,
		state: "completed",
		leaseId: "legacy-lease",
		lease: null,
		request,
		candidates: [
			{ index: 1, pid: null, pgid: 0, startedAt: LEGACY_MANIFEST_TIME, exitCode: 0, exitSignal: null, settled: true },
			{ index: 2, pid: null, pgid: 0, startedAt: LEGACY_MANIFEST_TIME, exitCode: 1, exitSignal: null, settled: true },
		],
		result: {
			ok: true,
			selection: {
				winnerIndex: 1,
				ranking: [1, 2],
				scores: [0.9, 0.1],
				criteria: ["correctness"],
				model: "deepseek-v4-flash",
				winnerSessionFile: "/s1.jsonl",
				winnerWorktree: "/w1",
				winnerBranch: "vf-1",
				winnerCommit: "winner",
				winnerTreeHash: "tree",
				winnerChanged: true,
				winnerScore: 0.9,
				winnerReport: "Final report for VF-GOOD: stored by an older writer.",
				winnerTrace: "trace",
				usage,
				distinctCandidates: 2,
				collapsed: [],
				equivalences: [],
				runnerUpSessionFiles: ["/s2.jsonl"],
			},
			failure: null,
			apply: null,
			artifacts: { traces: [], report: "winner-report.md", ranking: "ranking.json" },
			elapsedMs: 1,
			finishedAt: LEGACY_MANIFEST_TIME,
		},
	};
}

/**
 * A completed version-4 run record as the writer stored it before attempt
 * branches were named after the title: two attempts on
 * `pi-subagents/vf/<run>/w<i>`, w1 won and its
 * branch was handed back with the handoff block, both folders were removed
 * at the final capture, and nothing was staged (`apply` is null).
 */
export function storedHandedBackManifest(
	runId: string,
	sourceRepo: string,
	authorizedRecipients: string[] = ["session-origin"],
): VerifiedRunManifest {
	const branch = (index: number) => `pi-subagents/vf/${runId.replace(/^vf-/, "")}/w${index}`;
	const worktree = (index: number) => join(sourceRepo, "..", "worktrees", `attempt-${index}`);
	const commonDir = join(sourceRepo, ".git");

	const spec = (index: number): VerifiedCandidateSpec => ({
		index,
		sessionFile: `/s${index}.jsonl`,
		worktree: worktree(index),
		internalBranch: branch(index),
		childId: `child${index}`,
		recordsFolder: join(commonDir, "pi-subagents", `child${index}`),
		args: [],
		env: {},
		launchEntryCount: 0,
	});

	return {
		version: 4,
		runId,
		createdAt: LEGACY_MANIFEST_TIME,
		updatedAt: LEGACY_MANIFEST_TIME,
		state: "completed",
		leaseId: "stored-lease",
		lease: null,
		request: {
			kind: "verified-fanout",
			name: "vf-test",
			title: "VF stored run",
			piCommand: "pi",
			piCommandArgs: [],
			taskArtifact: "task.md",
			taskPrompt: "candidate task prompt",
			sourceRepo,
			baseCommit: "base",
			launchSnapshot: {
				commit: "snapshot",
				commonDir,
				worktreeRoot: join(sourceRepo, "..", "worktrees"),
				relativeCwd: "",
			},
			agent: "tester",
			candidateCount: 2,
			candidates: [spec(1), spec(2)],
			verifier: { model: "deepseek-v4-flash", thinking: null, env: {}, criteriaPath: "/criteria.md" },
			env: {},
			parentSessionId: "session-origin",
			authorizedRecipients,
			createdAt: LEGACY_MANIFEST_TIME,
		},
		candidates: [1, 2].map((index) => ({
			index,
			pid: null,
			pgid: 0,
			startedAt: LEGACY_MANIFEST_TIME,
			exitCode: 0,
			exitSignal: null,
			settled: true,
			capture: { commit: `capture${index}`, tree: `tree${index}`, changed: true },
		})),
		result: {
			ok: true,
			selection: {
				winnerIndex: 1,
				ranking: [1, 2],
				scores: [0.9, 0.1],
				criteria: ["correctness"],
				model: "deepseek-v4-flash",
				winnerSessionFile: "/s1.jsonl",
				winnerWorktree: worktree(1),
				winnerBranch: branch(1),
				winnerCommit: "capture1",
				winnerTreeHash: "tree1",
				winnerChanged: true,
				winnerScore: 0.9,
				winnerReport: "Final report for VF-GOOD: stored by the version-4 writer.",
				winnerTrace: "trace",
				usage: { calls: 2, inputTokens: 1, outputTokens: 1 },
				distinctCandidates: 2,
				collapsed: [],
				equivalences: [],
				runnerUpSessionFiles: ["/s2.jsonl"],
			},
			failure: null,
			apply: null,
			handoff: {
				branch: branch(1),
				snapshotCommit: "snapshot",
				captureCommit: "capture1",
				text: `Stored handoff block for ${branch(1)}.`,
				hasChanges: true,
			},
			attempts: [1, 2].map((index): VerifiedAttemptCapture => ({
				index,
				branch: branch(index),
				worktree: worktree(index),
				outcome: "removed",
				captureCommit: `capture${index}`,
				rescueBranch: null,
				reason: null,
			})),
			artifacts: { traces: [], report: "winner-report.md", ranking: "ranking.json" },
			elapsedMs: 1,
			finishedAt: LEGACY_MANIFEST_TIME,
		},
	};
}

/** Store the record of run `runId` byte for byte under `<baseDir>/vf-runs/<runId>`, as its writer left it; returns the run folder. */
export function writeStoredVerifiedRun(
	baseDir: string,
	runId: string,
	record: VerifiedRunManifest | JsonObject,
): string {
	const runDir = verifiedRunDirFor(baseDir, runId);
	mkdirSync(runDir, { recursive: true });
	writeFileSync(join(runDir, "manifest.json"), `${JSON.stringify(record, null, "\t")}\n`);

	return runDir;
}

export async function waitForVerifiedRunState(runDir: string, state: string): Promise<VerifiedRunManifest> {
	const deadline = Date.now() + 30_000;

	for (;;) {
		const manifest = readVerifiedRunManifest(runDir);

		if (manifest.state === state) return manifest;

		if (isTerminalRunState(manifest.state)) {
			throw new Error(`run reached ${manifest.state} while waiting for ${state}: ${manifest.result?.failure?.message}`);
		}

		if (Date.now() > deadline) throw new Error(`timed out waiting for state ${state}`);
		// oxlint-disable-next-line no-await-in-loop -- poll: each manifest read must follow the previous sleep.
		await sleep(100);
	}
}
