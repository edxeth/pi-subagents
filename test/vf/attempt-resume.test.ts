import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, it } from "node:test";
import { loadAgentDefaults } from "../../src/agents/definitions.ts";
import type { SubagentLaunchContext } from "../../src/launch/prep.ts";
import { resolveSubagentCwd } from "../../src/launch/runtime-paths.ts";
import { resumeSubagentSession, type ResumeServiceRuntime } from "../../src/runtime/resume-service.ts";
import { getLiveSlotCount, resetSpawnWidthForTest } from "../../src/runtime/spawn-width.ts";
import { resetSubagentStateForTest } from "../../src/runtime/wiring.ts";
import { readSubagentLaunchMetadata } from "../../src/session/launch-metadata-reader.ts";
import { assertNotVerifierAttemptSession } from "../../src/vf/run/attempt-session.ts";
import { cancelVerifiedRun, waitForVerifiedRunResult } from "../../src/vf/run/client.ts";
import { launchVerifiedFanOut, verifiedRunsBaseDir } from "../../src/vf/run/launch.ts";
import { readVerifiedRunManifest, type VerifiedCandidateSpec } from "../../src/vf/run/types.ts";
import { isPidAlive } from "../../src/vf/supervisor/manifest.ts";
import { assert, createTestDir, sleep } from "../support/index.ts";
import {
	buildSupervisedRun,
	gitRun as run,
	setupVerifiedRunFixture,
	writeStoredVerifiedRun,
} from "../support/verified-runs.ts";
import { isolateGitForSuite } from "../support/git-repository.ts";

/**
 * Attempt sessions of an llm-as-a-verifier run are not
 * resumable, whoever asks. The refusal is decided from the TARGET session:
 * the attempt's launch metadata names its run and index, and a session
 * without that record (`session-mode: standalone`, or launched by an older
 * build) is found in the run records of the project. A real launch or a
 * supervised run with the fake pi; the resuming parent has no verifier env.
 * The refusal changes nothing: no slot, no claim, no worktree, no session
 * entry.
 */

const RUN_TIMEOUT = 120_000;

/** Long enough that every attempt still waits when the test cancels the run. */
const ATTEMPT_WAIT_MS = "60000";

const RUNTIME_REACHED = "resume runtime reached; the attempt refusal must throw first";

/** A runtime whose every use fails: the refusal must come before resume uses it. */
const failFastResumeRuntime: ResumeServiceRuntime = {
	getShellReadyDelayMs() {
		throw new Error(RUNTIME_REACHED);
	},
	isMuxAvailable() {
		throw new Error(RUNTIME_REACHED);
	},
	watchBackgroundSubagent() {
		return Promise.reject(new Error(RUNTIME_REACHED));
	},
	watchSubagent() {
		return Promise.reject(new Error(RUNTIME_REACHED));
	},
	getWatcherSignal() {
		throw new Error(RUNTIME_REACHED);
	},
	startWidgetRefresh() {
		throw new Error(RUNTIME_REACHED);
	},
	getContextWindow() {
		throw new Error(RUNTIME_REACHED);
	},
	runningSubagents: new Map(),
	getParentSession: () => ({ sessionId: "resuming-parent", sessionFile: undefined }),
};

let fixtureRoot = "";

afterEach(() => {
	resetSubagentStateForTest();
	resetSpawnWidthForTest();
	// test/support/env.ts restores the tracked variables; these belong to the fake pi.
	delete process.env.TEST_CAPTURE_DIR;
	delete process.env.TEST_DELAY_BEFORE_MS;

	if (fixtureRoot) {
		rmSync(fixtureRoot, { recursive: true, force: true });
		fixtureRoot = "";
	}
});

/** The refusal the README quotes. */
function attemptRefusal(sessionFile: string, index: number, runId: string): string {
	return (
		`Cannot resume session ${sessionFile}: it is attempt w${index} of the llm-as-a-verifier run ${runId}; ` +
		"attempt sessions are not resumable. Launch the agent again for follow-up work."
	);
}

/** Every file below `dir` with its bytes, or a note that it is gone. */
function folderContent(dir: string): string {
	try {
		return readdirSync(dir, { recursive: true, encoding: "utf8" })
			.toSorted()
			.map((name) => {
				const path = join(dir, name);

				return statSync(path).isDirectory() ? `${name}/` : `${name}: ${readFileSync(path, "utf8")}`;
			})
			.join("\n");
	} catch (error) {
		return `unreadable: ${String(error)}`;
	}
}

/** What a resume could change for an attempt: worktrees, branches, its claim and records, its folder, its session. */
function attemptState(repo: string, spec: VerifiedCandidateSpec) {
	return {
		worktrees: run(repo, "worktree", "list", "--porcelain"),
		branches: run(repo, "for-each-ref", "--format=%(refname) %(objectname)", "refs/heads"),
		records: folderContent(spec.recordsFolder ?? ""),
		folder: folderContent(spec.worktree),
		session: readFileSync(spec.sessionFile, "utf8"),
		parent: run(repo, "status", "--porcelain"),
	};
}

/** A trusted VF agent with two attempts and `frontmatter` in a fresh repository, launched from a parent session. */
function setupProject(frontmatter = "") {
	const fixture = setupVerifiedRunFixture();
	const { repo, parent } = fixture;
	fixtureRoot = parent;
	const agents = join(repo, ".pi", "agents");
	mkdirSync(join(agents, "verifiers"), { recursive: true });
	writeFileSync(
		join(agents, "vf-worker.md"),
		`---\ndescription: vf test agent\nllm-as-a-verifier: true\nllm-as-a-verifier-candidates: 2\n${frontmatter}---\nAgent body.\n`,
	);
	writeFileSync(
		join(agents, "verifiers", "default.md"),
		"---\nmodel: deepseek/deepseek-v4-flash\nenv: |\n  DEEPSEEK_API_KEY=test-verifier-key\n---\n",
	);
	run(repo, "add", "-A");
	run(repo, "commit", "-q", "-m", "agent definition");

	const ctx: SubagentLaunchContext = {
		cwd: repo,
		sessionManager: {
			getSessionFile: () => join(parent, "parent-session.jsonl"),
			getSessionId: () => "parent-session",
			getLeafId: () => null,
		},
	};

	return { ...fixture, ctx };
}

/** Wait until the attempt's process started (the fake pi writes its capture first, then waits). */
async function waitForCaptures(captureDir: string, count: number): Promise<void> {
	for (let poll = 0; poll < 200; poll += 1) {
		if (readdirSync(captureDir).filter((name) => name.startsWith("argv-")).length >= count) return;

		// oxlint-disable-next-line no-await-in-loop -- poll: each look follows the previous sleep.
		await sleep(100);
	}

	throw new Error(`fewer than ${count} attempts started in ${captureDir}`);
}

/** Point the fake pi and the mock verifier at this test's fixture. */
function useAttemptEnv(fakePi: string, captureDir: string): void {
	process.env.PI_SUBAGENT_PI_COMMAND = fakePi;
	process.env.PI_SUBAGENT_VF_MOCK_VERIFIER = JSON.stringify({ goodMarker: "VF-GOOD", midMarker: "VF-MID" });
	process.env.PI_ARTIFACT_PROJECT_ROOT = createTestDir();
	process.env.TEST_CAPTURE_DIR = captureDir;
}

/** Wait until the run's supervisor exited, so nothing writes into the run folder any more. */
async function waitForSupervisorExit(runDir: string): Promise<void> {
	for (let poll = 0; poll < 300; poll += 1) {
		if (!isPidAlive(readVerifiedRunManifest(runDir).lease?.pid)) return;

		// oxlint-disable-next-line no-await-in-loop -- poll: each look follows the previous sleep.
		await sleep(100);
	}

	throw new Error(`the supervisor of ${runDir} did not exit`);
}

void describe("verifier attempt sessions are not resumable", () => {
	// The supervisor's own Git calls inherit process.env: none of the developer's Git configuration.
	isolateGitForSuite();

	void it("refuses a standalone attempt from another project after its run folder is gone", async () => {
		const { repo, fakePi, captureDir, ctx } = setupProject("session-mode: standalone\n");
		const agentDefs = loadAgentDefaults("vf-worker", undefined, repo, resolveSubagentCwd);
		assert.ok(agentDefs, "the vf-worker agent loads");
		useAttemptEnv(fakePi, captureDir);

		const { running, runDir, runId } = await launchVerifiedFanOut(
			{ name: "vf-run", title: "VF run", task: "do the thing", agent: "vf-worker" },
			agentDefs,
			ctx,
		);

		assert.ok(running.completionPromise);
		await running.completionPromise;
		const spec = readVerifiedRunManifest(runDir).request.candidates[1];
		await waitForSupervisorExit(runDir);
		// A standalone attempt had no session file at launch, so it has no launch record; only its own marker remains.
		assert.equal(readSubagentLaunchMetadata(spec.sessionFile), undefined, "a standalone attempt has no launch record");
		rmSync(runDir, { recursive: true, force: true });
		const before = readFileSync(spec.sessionFile, "utf8");
		const otherProject = createTestDir();
		const cwdBefore = process.cwd();
		process.chdir(otherProject);

		try {
			await assert.rejects(
				resumeSubagentSession({ sessionFile: spec.sessionFile, task: "continue" }, failFastResumeRuntime),
				(error: Error) => {
					assert.equal(error.message, attemptRefusal(spec.sessionFile, 2, runId));

					return true;
				},
			);
		} finally {
			process.chdir(cwdBefore);
			rmSync(otherProject, { recursive: true, force: true });
		}

		assert.equal(readFileSync(spec.sessionFile, "utf8"), before, "the session is unchanged");
	});

	void it("refuses a live attempt of a real launch from a parent without the verifier env, and changes nothing", async () => {
		const { repo, fakePi, captureDir, ctx } = setupProject();
		const agentDefs = loadAgentDefaults("vf-worker", undefined, repo, resolveSubagentCwd);
		assert.ok(agentDefs, "the vf-worker agent loads");
		useAttemptEnv(fakePi, captureDir);
		process.env.TEST_DELAY_BEFORE_MS = ATTEMPT_WAIT_MS;

		const { running, runDir, runId } = await launchVerifiedFanOut(
			{ name: "vf-run", title: "VF run", task: "do the thing", agent: "vf-worker" },
			agentDefs,
			ctx,
		);

		try {
			const spec = readVerifiedRunManifest(runDir).request.candidates[1];
			assert.equal(spec.index, 2);
			await waitForCaptures(captureDir, 2);
			// The launch wrote the attempt's own record: the target names its run, whatever directory the caller is in.
			assert.deepEqual(readSubagentLaunchMetadata(spec.sessionFile)?.verifierRun, { runId, index: 2 });
			assert.equal(process.env.PI_SUBAGENT_VF_RUN_DIR, undefined, "the resuming parent is not an attempt");
			const before = attemptState(repo, spec);
			const slotsBefore = getLiveSlotCount();

			await assert.rejects(
				resumeSubagentSession({ sessionFile: spec.sessionFile, task: "continue" }, failFastResumeRuntime),
				(error: Error) => {
					assert.equal(error.message, attemptRefusal(spec.sessionFile, 2, runId));

					return true;
				},
			);

			assert.deepEqual(attemptState(repo, spec), before, "the refusal changed nothing");
			assert.equal(getLiveSlotCount(), slotsBefore, "the refusal took no spawn slot");
		} finally {
			await cancelVerifiedRun(runDir, { timeoutMs: RUN_TIMEOUT });
			assert.ok(running.completionPromise);
			await running.completionPromise;
		}
	});

	void it("refuses an older attempt session without any marker, found in the project's run records", async () => {
		const { repo, fakePi, captureDir, parent } = setupVerifiedRunFixture();
		fixtureRoot = parent;
		process.env.PI_ARTIFACT_PROJECT_ROOT = createTestDir();
		const runsBaseDir = verifiedRunsBaseDir(process.cwd());
		// A folder among the runs that holds no readable run record is not a run; the search goes on past it.
		writeStoredVerifiedRun(runsBaseDir, "vf-not-a-run", { note: "not a run record" });

		// The resuming parent's project holds the run record, as for a launch from this folder.
		const { runDir, runId } = await buildSupervisedRun(
			repo,
			fakePi,
			captureDir,
			[
				{ marker: "VF-GOOD", change: "winner change" },
				{ marker: "VF-MID", change: "mid change" },
			],
			{ baseDir: runsBaseDir },
		);

		const manifest = await waitForVerifiedRunResult(runDir, { timeoutMs: RUN_TIMEOUT });
		const spec = manifest.request.candidates[1];
		// The harness spawns attempts without the launch planner: like a session from before the markers, it has none.
		assert.equal(readSubagentLaunchMetadata(spec.sessionFile), undefined, "the harness attempt has no launch record");
		assert.equal(existsSync(`${spec.sessionFile}.vf-attempt`), false, "the harness attempt has no sidecar");
		const before = readFileSync(spec.sessionFile, "utf8");

		await assert.rejects(
			resumeSubagentSession({ sessionFile: spec.sessionFile, task: "continue" }, failFastResumeRuntime),
			(error: Error) => {
				assert.equal(error.message, attemptRefusal(spec.sessionFile, 2, runId));

				return true;
			},
		);

		assert.equal(readFileSync(spec.sessionFile, "utf8"), before, "the session is unchanged");
		// A session no run lists is no attempt: the search reads every run folder, the unreadable one too, and lets it resume.
		assert.doesNotThrow(() => assertNotVerifierAttemptSession(join(parent, "ordinary-child.jsonl"), process.cwd()));
	});
	void it("refuses a session whose attempt marker cannot be used instead of resuming it as an ordinary child", () => {
		const dir = createTestDir();
		fixtureRoot = dir;
		const sessionFile = join(dir, "attempt.jsonl");

		for (const marker of ["{", JSON.stringify({ runId: "", index: 2 })]) {
			writeFileSync(`${sessionFile}.vf-attempt`, marker);
			assert.throws(
				() => assertNotVerifierAttemptSession(sessionFile, dir),
				(error: Error) => {
					assert.ok(error.message.startsWith(`Cannot resume session ${sessionFile}: the verifier attempt marker `));
					assert.ok(error.message.includes(`${sessionFile}.vf-attempt`), error.message);
					assert.match(error.message, /not resumable\. Nothing was changed\.$/);

					return true;
				},
				marker,
			);
		}
	});
});
