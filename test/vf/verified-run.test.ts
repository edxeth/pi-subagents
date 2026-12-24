import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, it } from "node:test";
import { loadAgentDefaults } from "../../src/agents/definitions.ts";
import {
	cancelVerifiedRun,
	listVerifiedRuns,
	respawnVerifiedSupervisor,
	waitForVerifiedRunResult,
} from "../../src/vf/run/client.ts";
import { launchVerifiedFanOut, VerifiedLaunchError, verifiedRunsBaseDir } from "../../src/vf/run/launch.ts";
import { resolveSubagentCwd } from "../../src/launch/process/runtime-paths.ts";
import type { SubagentLaunchContext } from "../../src/launch/prep.ts";
import { getPackagedCriteriaDir } from "../../src/vf/criteria.ts";
import { VerifierProfileError } from "../../src/vf/verifier-profile.ts";
import { readVerifiedRunManifest, verifiedRunFilePaths } from "../../src/vf/run/types.ts";
import { getLiveSlotCount, initializeSpawnWidthForSession } from "../../src/launch/spawn-width.ts";
import { runningSubagents } from "../../src/wiring.ts";
import { isPidAlive } from "../../src/process/pid-liveness.ts";
import { assert, createTestDir, waitUntil } from "../support/index.ts";
import {
	buildSupervisedRun,
	gitRun as run,
	setupVerifiedRunFixture as setupFixture,
	waitForVerifiedRunState as waitForState,
	type VerifiedRunRepoFixture,
} from "../support/verified-runs.ts";
import { isolateGitForSuite } from "../support/git-repository.ts";
import { trustProjectForTest } from "../support/project-trust.ts";
import { resetRuntimeSlots } from "../support/runtime-slots.ts";
import { resetSubagentState } from "../support/running-subagents.ts";

const RUN_TIMEOUT = 120_000;

let fixtureRoot = "";

function loadVfAgent(repo: string) {
	const defs = loadAgentDefaults("vf-worker", undefined, repo, resolveSubagentCwd, repo);
	assert.ok(defs, "vf-worker agent definition must load for the verified fan-out fixture");

	return defs;
}

interface VerifiedProjectFixture extends VerifiedRunRepoFixture {
	ctx: SubagentLaunchContext;
}

function setupProject(agentFrontmatter: string) {
	const { repo, parent, fakePi, captureDir } = setupFixture();
	fixtureRoot = parent;
	mkdirSync(join(repo, ".pi", "agents"), { recursive: true });
	writeFileSync(join(repo, ".pi", "agents", "vf-worker.md"), `---\n${agentFrontmatter}---\nAgent body.\n`);
	mkdirSync(join(repo, ".pi", "agents", "verifiers"), { recursive: true });
	writeFileSync(
		join(repo, ".pi", "agents", "verifiers", "default.md"),
		"---\nmodel: deepseek/deepseek-v4-flash\nenv: |\n  DEEPSEEK_API_KEY=test-verifier-key\n---\n",
	);
	run(repo, "add", "-A");
	run(repo, "commit", "-q", "-m", "agent definition");
	process.env.PI_SUBAGENT_PI_COMMAND = fakePi;
	process.env.PI_SUBAGENT_VF_MOCK_VERIFIER = JSON.stringify({ goodMarker: "VF-GOOD", midMarker: "VF-MID" });
	process.env.TEST_CAPTURE_DIR = captureDir;
	process.env.TEST_MARKER_MAP = JSON.stringify({ "1": "VF-GOOD", "2": "VF-MID", "3": "" });

	const ctx: SubagentLaunchContext = {
		cwd: repo,
		isProjectTrusted: trustProjectForTest(repo),
		sessionManager: {
			getSessionFile: () => join(parent, "parent-session.jsonl"),
			getSessionId: () => "parent-session",
			getLeafId: () => null,
		},
	};

	return { repo, parent, fakePi, captureDir, ctx } satisfies VerifiedProjectFixture;
}

afterEach(() => {
	resetSubagentState();
	resetRuntimeSlots("spawnWidth");

	if (fixtureRoot) {
		rmSync(fixtureRoot, { recursive: true, force: true });
		fixtureRoot = "";
	}
});

void describe("verified fan-out supervisor (live processes)", () => {
	isolateGitForSuite();

	void it("spawns N candidates, ranks traces, and records the winner", async () => {
		const { repo, fakePi, captureDir, parent } = setupFixture();
		fixtureRoot = parent;

		const { runDir, runId } = await buildSupervisedRun(repo, fakePi, captureDir, [
			{ marker: "VF-GOOD", change: "good change" },
			{ marker: "VF-MID", change: "mid change" },
			{ marker: "", change: "plain change" },
		]);

		const manifest = await waitForVerifiedRunResult(runDir, { timeoutMs: RUN_TIMEOUT });
		assert.equal(manifest.state, "completed", manifest.result?.failure?.message);
		assert.equal(manifest.result?.ok, true);
		assert.equal(manifest.result?.selection?.winnerIndex, 1);
		assert.equal(manifest.result?.selection?.ranking[0], 1);
		assert.equal(manifest.result?.selection?.distinctCandidates, 3);
		assert.match(manifest.result?.selection?.winnerReport ?? "", /Final report for VF-GOOD/);
		assert.match(manifest.result?.selection?.winnerTrace ?? "", /Final report for VF-GOOD/);
		assert.equal(readdirSync(captureDir).length, 3);
		const paths = verifiedRunFilePaths(runDir);
		assert.equal(existsSync(paths.ranking), true);
		assert.equal(manifest.result?.artifacts.traces.length, 3);
		assert.equal(manifest.result?.apply, null, "nothing is staged");
		assert.equal(manifest.result?.handoff?.branch, manifest.request.candidates[0].internalBranch);
		assert.equal(
			manifest.request.candidates[0].internalBranch,
			`verifier/vf-test-run-${runId.slice(runId.lastIndexOf("-") + 1)}/attempt-1`,
		);
		assert.equal(existsSync(manifest.request.candidates[0].worktree), false, "folder removed once final");
		assert.equal(run(repo, "show", `${manifest.request.candidates[0].internalBranch}:change.txt`), "good change");
		assert.equal(run(repo, "status", "--porcelain"), "", "the parent checkout is unchanged");
	});

	void it("fails the whole run when fewer than two distinct candidates completed", async () => {
		const { repo, fakePi, captureDir, parent } = setupFixture();
		fixtureRoot = parent;

		const { runDir } = await buildSupervisedRun(repo, fakePi, captureDir, [
			{ marker: "VF-GOOD", change: "good change" },
			{ marker: "VF-MID", exitCode: 1, change: "mid change" },
		]);

		const manifest = await waitForVerifiedRunResult(runDir, { timeoutMs: RUN_TIMEOUT });
		assert.equal(manifest.state, "failed");
		assert.equal(manifest.result?.ok, false);
		assert.equal(manifest.result?.selection, null);
		assert.equal(manifest.result?.failure?.code, "insufficient-distinct-candidates");
		assert.equal(run(repo, "status", "--porcelain"), "");
	});

	void it("adopts still-running candidates after a supervisor crash (no respawn, no double spend)", async () => {
		const { repo, fakePi, captureDir, parent } = setupFixture();
		fixtureRoot = parent;

		const { runDir } = await buildSupervisedRun(repo, fakePi, captureDir, [
			{ marker: "VF-GOOD", beforeMs: 4_000, change: "good change" },
			{ marker: "VF-MID", beforeMs: 4_000, change: "mid change" },
		]);

		const running = await waitForState(runDir, "running");
		const supervisorPid = running.lease?.pid;
		assert.ok(supervisorPid, "supervisor lease recorded");
		process.kill(supervisorPid, "SIGKILL");
		await waitUntil(() => !isPidAlive(supervisorPid), "the killed supervisor's exit", RUN_TIMEOUT);
		respawnVerifiedSupervisor(runDir);
		const manifest = await waitForVerifiedRunResult(runDir, { timeoutMs: RUN_TIMEOUT });
		assert.equal(manifest.state, "completed", manifest.result?.failure?.message);
		assert.equal(manifest.result?.selection?.winnerIndex, 1);
		assert.equal(readdirSync(captureDir).length, 2);
		assert.equal(manifest.result?.handoff?.branch, manifest.request.candidates[0].internalBranch);

		for (const spec of manifest.request.candidates) assert.equal(existsSync(spec.worktree), false, spec.worktree);
	});
});

void describe("verified fan-out orchestrator (one logical child)", () => {
	isolateGitForSuite();

	void it("returns one logical child with byte-identical candidate prompts and a single outcome", async () => {
		const { repo, parent, ctx } = setupProject(
			"description: vf test agent\nllm-as-a-verifier: true\ntask-expansion: shell\n",
		);

		const agentDefs = loadVfAgent(repo);
		assert.equal(agentDefs.llmAsVerifier, true);
		const artifactRoot = createTestDir();
		process.env.PI_SUBAGENT_CACHE_DIR = artifactRoot;

		const { running, runDir, runId } = await launchVerifiedFanOut(
			{ name: "vf-run", title: "VF run", task: "do the thing now !`echo $$`", agent: "vf-worker" },
			agentDefs,
			ctx,
		);

		assert.equal(runningSubagents.size, 1, "exactly one logical child registered");
		assert.equal(running.verifiedRunDir, runDir);
		const manifest = readVerifiedRunManifest(runDir);
		assert.equal(manifest.request.candidates.length, 3);

		const taskArgs = manifest.request.candidates.map((candidate) => candidate.args.find((arg) => arg.startsWith("@")));

		assert.deepEqual(taskArgs, [taskArgs[0], taskArgs[0], taskArgs[0]], "byte-identical task artifact arg");
		const taskArtifactArg = taskArgs[0];
		assert.ok(taskArtifactArg, "task artifact arg present on every candidate");
		assert.equal(existsSync(taskArtifactArg.slice(1)), true, "frozen task artifact exists once");
		assert.match(
			readFileSync(taskArtifactArg.slice(1), "utf8"),
			/do the thing now \d+/,
			"the frozen task holds the expanded value",
		);

		const sessionArgs = manifest.request.candidates.map(
			(candidate) => candidate.args[candidate.args.indexOf("--session") + 1],
		);

		assert.equal(new Set(sessionArgs).size, 3, "per-candidate durable sessions");

		for (const candidate of manifest.request.candidates) {
			assert.equal(candidate.env.PI_SUBAGENT_SPAWN_BUDGET, "0");
			assert.match(candidate.env.PI_DENY_TOOLS ?? "", /subagent/);
		}

		assert.equal(getLiveSlotCount(), 3, "N candidates hold N spawn slots");
		assert.ok(running.completionPromise, "logical child exposes a completion promise");
		const result = await running.completionPromise;
		assert.equal(result.exitCode, 0);
		assert.match(result.summary, /Final report for VF-GOOD/);
		assert.match(result.summary, new RegExp(runId));
		assert.equal(getLiveSlotCount(), 0, "all N slots released at completion");
		const finalManifest = readVerifiedRunManifest(runDir);
		assert.equal(finalManifest.state, "completed");
		assert.ok(result.deliveryId, "origin delivery carries a lease deliveryId");
		assert.equal(result.deliveryId, `${runId}-g1`);
		writeFileSync(join(parent, "parent-session.jsonl"), `{"deliveryId":"${result.deliveryId}"}\n`);
		await waitUntil(
			() => existsSync(verifiedRunFilePaths(runDir).deliveryReceipt),
			"receipt written after the deliveryId persisted in the origin session",
			9_000,
		);
		assert.equal(
			existsSync(verifiedRunFilePaths(runDir).deliveryClaim),
			false,
			"the live path no longer writes bare claims",
		);
		assert.equal(existsSync(finalManifest.result?.selection?.winnerWorktree ?? ""), false);
		assert.equal(finalManifest.result?.handoff?.hasChanges, false);
		assert.match(result.summary, /## Worktree handoff/);
		assert.equal(
			run(repo, "show-ref", "--verify", `refs/heads/${finalManifest.request.candidates[0].internalBranch}`).length > 0,
			true,
			"winner branch retained",
		);
		assert.equal(run(repo, "status", "--porcelain"), "");
		rmSync(artifactRoot, { recursive: true, force: true });
	});

	void it("reserves all N slots atomically and fails closed before worktrees when width is short", async () => {
		const { parent, ctx } = setupProject(
			"description: vf test agent\nllm-as-a-verifier: true\nllm-as-a-verifier-candidates: 3\n",
		);

		const agentDefs = loadVfAgent(ctx.cwd);
		const artifactRoot = createTestDir();
		process.env.PI_SUBAGENT_CACHE_DIR = artifactRoot;
		initializeSpawnWidthForSession({ PI_SUBAGENT_SPAWN_WIDTH: "2" });
		await assert.rejects(
			launchVerifiedFanOut(
				{ name: "vf-run", title: "VF run", task: "do the thing", agent: "vf-worker" },
				agentDefs,
				ctx,
			),
			(error: VerifiedLaunchError) => {
				assert.equal(error.code, "spawn_width");

				return true;
			},
		);
		assert.deepEqual(listVerifiedRuns(artifactRoot), [], "no run was started");
		assert.equal(existsSync(join(parent, "worktrees")), false, "no worktrees created");
		rmSync(artifactRoot, { recursive: true, force: true });
	});

	void it("freezes authorized recipients (origin plus ancestors) into the launch request", async () => {
		const { repo, parent, ctx } = setupProject("description: vf test agent\nllm-as-a-verifier: true\n");

		const ancestorFile = join(parent, "ancestor-session.jsonl");
		const childFile = join(parent, "parent-session.jsonl");

		const header = (id: string, extra: Record<string, string> = {}) =>
			`${JSON.stringify({ type: "session", version: 1, id, timestamp: "2026-08-25T00:00:00Z", cwd: repo, ...extra })}\n`;

		writeFileSync(ancestorFile, header("session-ancestor"));
		writeFileSync(childFile, header("session-child", { parentSession: ancestorFile }));
		const childCtx = { ...ctx, sessionManager: { ...ctx.sessionManager, getSessionId: () => "session-child" } };

		const artifactRoot = createTestDir();
		process.env.PI_SUBAGENT_CACHE_DIR = artifactRoot;

		const { running, runDir } = await launchVerifiedFanOut(
			{ name: "vf-run", title: "VF run", task: "freeze recipients", agent: "vf-worker" },
			loadVfAgent(repo),
			childCtx,
		);

		try {
			const manifest = readVerifiedRunManifest(runDir);
			assert.deepEqual(manifest.request.authorizedRecipients, ["session-child", "session-ancestor"]);
		} finally {
			await cancelVerifiedRun(runDir, { timeoutMs: RUN_TIMEOUT });
			assert.ok(running.completionPromise);
			await running.completionPromise;
			rmSync(artifactRoot, { recursive: true, force: true });
		}
	});

	void it("threads the frontmatter criteria into the frozen verifier request (precedence over the packaged generic fallback)", async () => {
		const artifactRoot = createTestDir();
		const parents: string[] = [];
		process.env.PI_SUBAGENT_CACHE_DIR = artifactRoot;

		try {
			const custom = setupProject(
				"description: vf test agent\nllm-as-a-verifier: true\nllm-as-a-verifier-criteria: rubrics/custom.md\n",
			);

			parents.push(custom.parent);
			mkdirSync(join(custom.repo, "rubrics"), { recursive: true });
			writeFileSync(
				join(custom.repo, "rubrics", "custom.md"),
				"# Rubric\n\n## Criteria\n\n### Fit {#fit}\n\nJudge the fit only.\n",
			);
			run(custom.repo, "add", "-A");
			run(custom.repo, "commit", "-q", "-m", "custom rubric");

			const customLaunch = await launchVerifiedFanOut(
				{ name: "vf-run", title: "VF run", task: "do the thing", agent: "vf-worker" },
				loadVfAgent(custom.repo),
				custom.ctx,
			);

			const customManifest = readVerifiedRunManifest(customLaunch.runDir);
			assert.equal(
				customManifest.request.verifier.criteriaPath,
				join(custom.repo, "rubrics", "custom.md"),
				"frontmatter path value resolves against the launch cwd",
			);

			const builtin = setupProject(
				"description: vf test agent\nllm-as-a-verifier: true\nllm-as-a-verifier-criteria: code-change\n",
			);

			parents.push(builtin.parent);

			const builtinLaunch = await launchVerifiedFanOut(
				{ name: "vf-run", title: "VF run", task: "do the thing", agent: "vf-worker" },
				loadVfAgent(builtin.repo),
				builtin.ctx,
			);

			assert.equal(
				readVerifiedRunManifest(builtinLaunch.runDir).request.verifier.criteriaPath,
				join(getPackagedCriteriaDir(), "code-change.md"),
				"built-in name selects the packaged rubric",
			);

			const fallback = setupProject("description: vf test agent\nllm-as-a-verifier: true\n");
			parents.push(fallback.parent);

			const fallbackLaunch = await launchVerifiedFanOut(
				{ name: "vf-run", title: "VF run", task: "do the thing", agent: "vf-worker" },
				loadVfAgent(fallback.repo),
				fallback.ctx,
			);

			assert.equal(
				readVerifiedRunManifest(fallbackLaunch.runDir).request.verifier.criteriaPath,
				join(getPackagedCriteriaDir(), "generic.md"),
				"absent value falls back to the packaged generic rubric",
			);

			for (const launch of [customLaunch, builtinLaunch, fallbackLaunch]) {
				assert.ok(launch.running.completionPromise, "logical child exposes a completion promise");
				// oxlint-disable-next-line no-await-in-loop -- sequential: settle each supervised run in order so none outlives the test.
				const result = await launch.running.completionPromise;
				assert.equal(result.exitCode, 0);
			}
		} finally {
			for (const parent of parents) rmSync(parent, { recursive: true, force: true });
			rmSync(artifactRoot, { recursive: true, force: true });
		}
	});

	void it("launches from a dirty parent: every attempt starts from the one launch snapshot", async () => {
		const { repo, ctx } = setupProject("description: vf test agent\nllm-as-a-verifier: true\n");
		const agentDefs = loadVfAgent(repo);
		writeFileSync(join(repo, "dirty.txt"), "dirty\n");
		const statusBefore = run(repo, "status", "--porcelain");
		const artifactRoot = createTestDir();
		process.env.PI_SUBAGENT_CACHE_DIR = artifactRoot;

		const { running, runDir } = await launchVerifiedFanOut(
			{ name: "vf-run", title: "VF run", task: "do the thing", agent: "vf-worker" },
			agentDefs,
			ctx,
		);

		assert.ok(running.completionPromise);
		await running.completionPromise;
		const manifest = readVerifiedRunManifest(runDir);
		assert.equal(manifest.version, 4);

		for (const spec of manifest.request.candidates) {
			assert.equal(run(repo, "show", `${spec.internalBranch}:dirty.txt`), "dirty");
		}

		assert.equal(run(repo, "status", "--porcelain"), statusBefore, "the parent checkout is unchanged");
		rmSync(artifactRoot, { recursive: true, force: true });
	});

	void it("fails the launch outside a Git repository, naming the folder, before anything is created", async () => {
		const { repo, ctx } = setupProject("description: vf test agent\nllm-as-a-verifier: true\n");
		const agentDefs = loadVfAgent(repo);
		const outside = createTestDir();
		const artifactRoot = createTestDir();
		process.env.PI_SUBAGENT_CACHE_DIR = artifactRoot;
		await assert.rejects(
			launchVerifiedFanOut(
				{ name: "vf-run", title: "VF run", task: "do the thing", agent: "vf-worker", cwd: outside },
				agentDefs,
				ctx,
			),
			(error: Error) => error.message.includes(outside) && /not inside a Git repository/.test(error.message),
		);
		assert.deepEqual(listVerifiedRuns(artifactRoot), []);
		rmSync(artifactRoot, { recursive: true, force: true });
	});

	void it("refuses the project verifier profile of a project the parent does not trust, before anything is created", async () => {
		const { repo, ctx } = setupProject("description: vf test agent\nllm-as-a-verifier: true\n");
		const agentDefs = loadVfAgent(repo);
		process.env.PI_CODING_AGENT_DIR = createTestDir();
		const artifactRoot = createTestDir();
		process.env.PI_SUBAGENT_CACHE_DIR = artifactRoot;

		await assert.rejects(
			launchVerifiedFanOut({ name: "vf-run", title: "VF run", task: "do the thing", agent: "vf-worker" }, agentDefs, {
				...ctx,
				isProjectTrusted: () => false,
			}),
			(error: Error) => error instanceof VerifierProfileError && /verifier model is not configured/.test(error.message),
		);
		assert.deepEqual(listVerifiedRuns(verifiedRunsBaseDir(repo)), [], "no run record was written");
		assert.equal(run(repo, "branch", "--list", "verifier/*"), "", "no attempt branch was created");
		rmSync(artifactRoot, { recursive: true, force: true });
	});

	void it("rolls back the attempt worktrees and their branches when the supervisor cannot start", async () => {
		const { repo, ctx } = setupProject("description: vf test agent\nllm-as-a-verifier: true\n");
		const agentDefs = loadVfAgent(repo);
		const artifactRoot = createTestDir();
		process.env.PI_SUBAGENT_CACHE_DIR = artifactRoot;
		process.env.PI_SUBAGENT_SUPERVISOR_RUNTIME = '""';
		const statusBefore = run(repo, "status", "--porcelain");

		await assert.rejects(
			launchVerifiedFanOut(
				{ name: "vf-run", title: "VF run", task: "do the thing", agent: "vf-worker" },
				agentDefs,
				ctx,
			),
			/PI_SUBAGENT_SUPERVISOR_RUNTIME did not contain a command/,
		);

		const [runDir] = listVerifiedRuns(verifiedRunsBaseDir(repo));
		assert.ok(runDir, "the launch wrote its run record before starting the supervisor");
		const specs = readVerifiedRunManifest(runDir).request.candidates;
		assert.ok(specs.length > 1, "the fan-out planned several attempts");

		for (const spec of specs) {
			assert.equal(existsSync(spec.worktree), false, `the attempt folder ${spec.worktree} was removed`);
			assert.ok(spec.recordsFolder, "a version 4 attempt names its records folder");
			assert.equal(existsSync(spec.recordsFolder), false, `the records folder ${spec.recordsFolder} was removed`);
		}

		assert.equal(run(repo, "branch", "--list", "verifier/*"), "", "the attempt branches were deleted");
		assert.equal(
			run(repo, "worktree", "list", "--porcelain").match(/^worktree /gm)?.length,
			1,
			"only the parent checkout",
		);
		assert.equal(run(repo, "status", "--porcelain"), statusBefore, "the parent checkout is unchanged");
		rmSync(artifactRoot, { recursive: true, force: true });
	});

	void it("carries a multi-word PI_SUBAGENT_PI_COMMAND prefix into every candidate argv", async () => {
		const { repo, fakePi, captureDir, ctx } = setupProject("description: vf test agent\nllm-as-a-verifier: true\n");
		fixtureRoot = join(captureDir, "..");
		process.env.PI_SUBAGENT_PI_COMMAND = `${process.execPath} ${fakePi}`;
		const agentDefs = loadVfAgent(repo);
		const artifactRoot = createTestDir();
		process.env.PI_SUBAGENT_CACHE_DIR = artifactRoot;

		const { running, runDir } = await launchVerifiedFanOut(
			{ name: "vf-run", title: "VF run", task: "do the thing", agent: "vf-worker" },
			agentDefs,
			ctx,
		);

		const manifest = readVerifiedRunManifest(runDir);
		assert.equal(manifest.request.piCommand, process.execPath);
		assert.deepEqual(manifest.request.piCommandArgs, [fakePi]);
		assert.ok(running.completionPromise, "logical child exposes a completion promise");
		const result = await running.completionPromise;
		assert.equal(result.exitCode, 0);

		const captures = readdirSync(captureDir)
			.filter((name) => name.startsWith("argv-"))
			.map((name) => JSON.parse(readFileSync(join(captureDir, name), "utf8")));

		assert.equal(captures.length, 3, "all three candidates actually spawned through the wrapper");

		for (const capture of captures) {
			assert.equal(
				capture.argv[1],
				fakePi,
				`wrapper script must be argv[1]: ${JSON.stringify(capture.argv.slice(0, 3))}`,
			);
			assert.equal(capture.argv[2], "-p", "candidate pi args follow the wrapper prefix");
		}

		rmSync(artifactRoot, { recursive: true, force: true });
	});

	void it("seeds each candidate session header with the candidate's worktree cwd", async () => {
		const { repo, ctx } = setupProject("description: vf test agent\nllm-as-a-verifier: true\n");
		const agentDefs = loadVfAgent(repo);
		const artifactRoot = createTestDir();
		process.env.PI_SUBAGENT_CACHE_DIR = artifactRoot;

		const { running } = await launchVerifiedFanOut(
			{ name: "vf-run", title: "VF run", task: "do the thing", agent: "vf-worker" },
			agentDefs,
			ctx,
		);

		const registry = runningSubagents.get(running.id);
		assert.ok(registry, "logical child registered in running state");
		assert.ok(registry.verifiedRunDir, "registry records the verified run dir");
		const manifest = readVerifiedRunManifest(registry.verifiedRunDir);

		for (const candidate of manifest.request.candidates) {
			const header = JSON.parse(readFileSync(candidate.sessionFile, "utf8").split("\n", 1)[0]);
			assert.equal(header.type, "session");
			assert.equal(
				header.cwd,
				candidate.worktree,
				`candidate w${candidate.index} session header must record the worktree cwd, not the source cwd`,
			);
		}

		assert.ok(running.completionPromise, "logical child exposes a completion promise");
		const result = await running.completionPromise;
		assert.equal(result.exitCode, 0);
		rmSync(artifactRoot, { recursive: true, force: true });
	});
});
