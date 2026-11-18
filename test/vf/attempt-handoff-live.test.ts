import { spawn, spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, afterEach, describe, it } from "node:test";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { resumeSubagentSession, type ResumeServiceRuntime } from "../../src/runtime/resume-service.ts";
import { getPackagedCriteriaDir } from "../../src/vf/criteria.ts";
import { adoptVerifiedRuns } from "../../src/vf/run/adopt.ts";
import { verifiedRunToSubagentResult } from "../../src/vf/run/launch-delivery.ts";
import { verifiedRunsBaseDir } from "../../src/vf/run/launch.ts";
import {
	cancelVerifiedRun,
	isVerifiedRunOrphaned,
	attachVerifiedRun,
	respawnVerifiedSupervisor,
	retryVerifiedRunVerification,
	waitForVerifiedRunResult,
} from "../../src/vf/run/client.ts";
import {
	isTerminalRunState,
	readVerifiedRunManifest,
	verifiedRunFilePaths,
	writeVerifiedRunManifest,
	type VerifiedRunManifest,
} from "../../src/vf/run/types.ts";
import { releaseAttemptClaims } from "../../src/vf/supervisor/attempt-worktrees.ts";
import { isPidAlive } from "../../src/runtime/pid-liveness.ts";
import { sweepLeftoverWorktrees } from "../../src/worktree/sweep.ts";
import { assert, createTestDir, sleep } from "../support/index.ts";
import { provisionAttemptRun } from "../support/attempt-runs.ts";
import { adoptFixtureGroup, killFixtureGroups } from "../support/process-fixtures.ts";
import {
	buildSupervisedRun,
	gitRun as run,
	setupVerifiedRunFixture,
	waitForVerifiedRunState,
} from "../support/verified-runs.ts";
import { isolateGitForSuite } from "../support/git-repository.ts";
import { liveClaimant } from "../support/worktree-records.ts";

/**
 * LLM-as-a-Verifier attempts on child worktrees, with the REAL detached
 * supervisor over REAL attempt worktrees and the mock verifier backend: the
 * winner is no longer staged into the parent checkout; its branch is handed
 * back with the handoff block, runner-up branches stay, every stopped attempt is
 * captured, and attempt folders are removed only once the run is final. A
 * replacement supervisor finishes an interrupted cleanup and never starts an
 * attempt whose launch the record cannot rule out; a cancelled halted run is
 * delivered once more. The deterministic part of this contract is in
 * attempt-handoff.test.ts.
 */

const RUN_TIMEOUT = 120_000;

/** How long a cleanup-only replacement may take: longer than its claim wait (60 s), so a held claim shows as its exit. */
const REPLACEMENT_BUDGET_MS = 90_000;

/** How long a supervisor may take to exit after it recorded the cleanup (it releases the claims last). */
const EXIT_BUDGET_MS = 10_000;

let fixtureRoot = "";

/** Fixture roots that outlive one test's `fixtureRoot`; removed after the suite. */
const extraRoots: string[] = [];

afterEach(() => {
	if (fixtureRoot) rmSync(fixtureRoot, { recursive: true, force: true });

	fixtureRoot = "";
});

after(() => {
	killFixtureGroups();

	for (const dir of extraRoots) rmSync(dir, { recursive: true, force: true });
});

/**
 * The verified-run resume guard must throw before any runtime member is
 * touched; every member fails loudly so a regression in that ordering fails
 * this test instead of silently proceeding.
 */
const failFastResumeRuntime: ResumeServiceRuntime = {
	getShellReadyDelayMs() {
		throw new Error("resume runtime reached; the verified-run guard must throw first");
	},
	isMuxAvailable() {
		throw new Error("resume runtime reached; the verified-run guard must throw first");
	},
	watchBackgroundSubagent() {
		return Promise.reject(new Error("resume runtime reached; the verified-run guard must throw first"));
	},
	watchSubagent() {
		return Promise.reject(new Error("resume runtime reached; the verified-run guard must throw first"));
	},
	getWatcherSignal() {
		throw new Error("resume runtime reached; the verified-run guard must throw first");
	},
	startWidgetRefresh() {
		throw new Error("resume runtime reached; the verified-run guard must throw first");
	},
	getContextWindow() {
		throw new Error("resume runtime reached; the verified-run guard must throw first");
	},
	runningSubagents: new Map(),
};

function readdirCount(dir: string): number {
	return readdirSync(dir).length;
}

function branchTip(repo: string, branch: string): string {
	return run(repo, "rev-parse", "--verify", `refs/heads/${branch}`);
}

/** Every attempt's branch exists and its claim is no longer held; returns the branches. */
function assertBranchesKeptAndClaimsReleased(repo: string, manifest: VerifiedRunManifest): string[] {
	return manifest.request.candidates.map((spec) => {
		assert.match(branchTip(repo, spec.internalBranch), /^[0-9a-f]{40}$/, `branch ${spec.internalBranch} stays`);
		assert.ok(spec.recordsFolder, "a version 4 attempt records its records folder");
		assert.equal(existsSync(join(spec.recordsFolder, "claim")), false, `claim of w${spec.index} released`);

		return spec.internalBranch;
	});
}

function sweepRepo(repo: string, parent: string) {
	return sweepLeftoverWorktrees({
		cwd: repo,
		claimant: () => Promise.resolve(liveClaimant()),
		env: { PI_SUBAGENT_WORKTREE_DIR: join(parent, "worktrees") },
	});
}

/** The supervisor log's last lines, for a failure message. */
function supervisorLogTail(runDir: string): string {
	const log = verifiedRunFilePaths(runDir).supervisorLog;

	return existsSync(log) ? readFileSync(log, "utf8").split("\n").slice(-20).join("\n") : "(no supervisor log)";
}

/**
 * Poll the run record until `done` holds. Past `budgetMs`, fail with what
 * was awaited, the record's state, and both logs, so a slow or stuck
 * supervisor names its last step.
 */
async function waitForRecord(
	runDir: string,
	what: string,
	done: (manifest: VerifiedRunManifest) => boolean,
	budgetMs: number,
	stopLog: string,
): Promise<VerifiedRunManifest> {
	const deadline = Date.now() + budgetMs;

	for (;;) {
		const manifest = readVerifiedRunManifest(runDir);

		if (done(manifest)) return manifest;

		if (Date.now() > deadline) {
			const stops = existsSync(stopLog) ? readFileSync(stopLog, "utf8") : "(no stop logged)";

			assert.fail(
				`waited ${budgetMs} ms for ${what}; state ${manifest.state}, lease pid ${manifest.lease?.pid ?? "none"} ` +
					`(alive: ${isPidAlive(manifest.lease?.pid)}), attempts ${JSON.stringify(manifest.result?.attempts)}\n` +
					`stop log:\n${stops}\nsupervisor log:\n${supervisorLogTail(runDir)}`,
			);
		}

		// oxlint-disable-next-line no-await-in-loop -- poll: each read must follow the previous sleep.
		await sleep(100);
	}
}

interface SupervisorStop {
	binDir: string;
	/** Created by the one step that stopped the supervisor. */
	marker: string;
	/** One line per stop: the supervisor's PID and the Git command it had just finished. */
	log: string;
}

/**
 * A `git` wrapper for PATH that stops the supervisor at one deterministic,
 * logged step: right after its first successful `git worktree remove`, the
 * supervisor that called it is SIGKILLed. No process of the supervisor's
 * process group may outlive it: a test runner that is a child subreaper and
 * reaps only at its end (the quality gate's coverage runner) would keep an
 * orphaned wrapper as a zombie in that group, which keeps the dead
 * supervisor's claims from ever being proven released (proof of stop counts
 * zombies), and the replacement could never own them. Node has no `setpgid`,
 * so the wrapper exits normally and leaves the kill to a detached stopper (its
 * own process group) that holds the wrapper's stdout and stderr: the
 * supervisor reaps the wrapper but its Git call, which ends on `close`, stays
 * pending until the stopper has seen the wrapper reaped (`ps` prints nothing
 * for it) and killed the supervisor, so the supervisor takes no further step.
 */
function installSupervisorStop(parent: string): SupervisorStop {
	const realGit = spawnSync("sh", ["-c", "command -v git"], { encoding: "utf8" }).stdout.trim();
	const binDir = join(parent, "bin");
	const marker = join(parent, "stopped-after-removal");
	const log = join(parent, "supervisor-stop.log");
	const script = join(parent, "stop-supervisor.mjs");

	assert.ok(realGit, "git is on PATH");
	mkdirSync(binDir);
	writeFileSync(
		script,
		[
			'import { spawn, spawnSync } from "node:child_process";',
			'import { appendFileSync, closeSync, openSync } from "node:fs";',
			'const STOPPER = "--test-supervisor-stopper";',
			"const args = process.argv.slice(2);",
			"if (args[0] === STOPPER) {",
			"	const [, supervisor, wrapper, command] = args;",
			"	const deadline = Date.now() + 10_000;",
			'	while (spawnSync("ps", ["-o", "stat=", "-p", wrapper], { encoding: "utf8" }).stdout.trim() !== "") {',
			"		if (Date.now() > deadline) {",
			`\t\t\tappendFileSync(${JSON.stringify(log)}, \`wrapper \${wrapper} was never reaped\\n\`);`,
			"			process.exit(1);",
			"		}",
			"		Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20);",
			"	}",
			`\tappendFileSync(${JSON.stringify(log)}, \`stopped supervisor \${supervisor} after: git \${command}\\n\`);`,
			'	process.kill(Number(supervisor), "SIGKILL");',
			"	process.exit(0);",
			"}",
			`const status = spawnSync(${JSON.stringify(realGit)}, args, { stdio: "inherit" }).status ?? 1;`,
			'if (status === 0 && ` ${args.join(" ")} `.includes(" worktree remove ")) {',
			"	try {",
			`\t\tcloseSync(openSync(${JSON.stringify(marker)}, "wx"));`,
			"	} catch {",
			"		process.exit(status);",
			"	}",
			'	spawn(process.execPath, [process.argv[1], STOPPER, String(process.ppid), String(process.pid), args.join(" ")], {',
			"		detached: true,",
			'		stdio: ["ignore", "inherit", "inherit"],',
			"	}).unref();",
			"}",
			"process.exit(status);",
			"",
		].join("\n"),
	);
	writeFileSync(
		join(binDir, "git"),
		`#!/bin/sh\nexec ${JSON.stringify(process.execPath)} ${JSON.stringify(script)} "$@"\n`,
	);
	chmodSync(join(binDir, "git"), 0o755);

	return { binDir, marker, log };
}

/** Text of a custom message's content, which the adoption path always sends as a plain string. */
function messageText(content: string | Array<{ type: string; text?: string }>): string {
	return Array.isArray(content) ? content.map((block) => block.text ?? "").join("") : content;
}

/** The messages an adopting session sent, as plain text. */
interface CapturedSink {
	messages: string[];
	sink: Pick<ExtensionAPI, "sendMessage">;
}

function captureSink(): CapturedSink {
	const messages: string[] = [];

	return { messages, sink: { sendMessage: (message) => void messages.push(messageText(message.content)) } };
}

/**
 * Turn a fixture run's attempts into scripted launches: the fake `pi` leaves
 * one capture file per start in `captureDir`, and the mock verifier ranks them.
 */
function scriptAttempts(manifest: VerifiedRunManifest, fakePi: string, captureDir: string): void {
	const { request } = manifest;

	request.piCommand = process.execPath;
	request.env = { PATH: process.env.PATH ?? "", HOME: process.env.HOME ?? "" };
	request.verifier = {
		model: "deepseek-v4-flash",
		thinking: null,
		env: {},
		criteriaPath: join(getPackagedCriteriaDir(), "generic.md"),
		mockVerifier: { goodMarker: "VF-GOOD", midMarker: "VF-MID" },
	};

	for (const spec of request.candidates) {
		spec.args = [fakePi];
		spec.env = {
			PI_SUBAGENT_SESSION: spec.sessionFile,
			TEST_CAPTURE_DIR: captureDir,
			TEST_MARKER: spec.index === 1 ? "VF-GOOD" : "VF-MID",
			TEST_CHANGE: `change ${spec.index}`,
		};
	}
}

void describe("verified fan-out handoff on attempt worktrees (live processes)", () => {
	// The supervisor's own Git calls inherit process.env: none of the developer's Git configuration.
	isolateGitForSuite();

	void it("captures mixed successful and failed attempts, hands back the winner's branch, and removes folders only when final", async () => {
		const { repo, fakePi, captureDir, parent } = setupVerifiedRunFixture();
		fixtureRoot = parent;
		// No clean-tree gate: an uncommitted parent file reaches every attempt through the launch snapshot.
		writeFileSync(join(repo, "parent-work.txt"), "uncommitted parent work\n");
		const statusBefore = run(repo, "status", "--porcelain");

		const { runDir } = await buildSupervisedRun(repo, fakePi, captureDir, [
			{ marker: "VF-GOOD", change: "good change" },
			{ marker: "VF-MID", change: "mid change" },
			{ marker: "", change: "failed change", exitCode: 1 },
		]);

		const manifest = await waitForVerifiedRunResult(runDir, { timeoutMs: RUN_TIMEOUT });
		assert.equal(manifest.version, 4);
		assert.equal(manifest.state, "completed", manifest.result?.failure?.message);
		assert.equal(manifest.result?.apply, null, "nothing is staged");
		assert.equal(run(repo, "status", "--porcelain"), statusBefore, "the parent checkout is unchanged");

		// Every stopped attempt was captured on its branch, the failed one too; only completed ones were candidates.
		for (const spec of manifest.request.candidates) {
			assert.equal(run(repo, "show", `${spec.internalBranch}:parent-work.txt`), "uncommitted parent work");
		}

		assert.equal(run(repo, "show", `${manifest.request.candidates[2].internalBranch}:change.txt`), "failed change");
		assert.equal(manifest.result?.selection?.distinctCandidates, 2, "the failed attempt is not a candidate");
		assert.equal(manifest.result?.selection?.winnerIndex, 1);

		// Final: every folder is gone, every branch stays, the claims are released.
		assert.deepEqual(
			manifest.result?.attempts?.map((attempt) => attempt.outcome),
			["removed", "removed", "removed"],
		);

		for (const spec of manifest.request.candidates) assert.equal(existsSync(spec.worktree), false);

		const branches = assertBranchesKeptAndClaimsReleased(repo, manifest);
		const handoff = manifest.result?.handoff;
		assert.ok(handoff, "the winner's handoff is recorded");
		assert.equal(handoff.branch, branches[0]);
		assert.equal(handoff.snapshotCommit, manifest.request.launchSnapshot?.commit);
		assert.equal(handoff.captureCommit, branchTip(repo, branches[0]));
		assert.equal(run(repo, "show", `${handoff.captureCommit}:change.txt`), "good change");

		const result = verifiedRunToSubagentResult(manifest, runDir, { name: "vf-run", task: "t" }, Date.now());
		assert.match(result.summary, /Final report for VF-GOOD/);
		assert.match(result.summary, /## Worktree handoff/);
		assert.ok(result.summary.includes(`git -C '${manifest.request.sourceRepo}' diff`), "the anchored command");
		assert.ok(result.summary.includes(`${handoff.snapshotCommit} ${handoff.captureCommit} | git -C`));
		assert.ok(result.summary.includes(`winner handed back on branch \`${branches[0]}\``));

		for (const runnerUp of branches.slice(1)) assert.ok(result.summary.includes(runnerUp), `footer names ${runnerUp}`);

		assert.doesNotMatch(result.summary, /git diff --staged|git reset --hard/);
	});

	void it("captures every attempt when all fail: the run is final, the footer names the branches, no command", async () => {
		const { repo, fakePi, captureDir, parent } = setupVerifiedRunFixture();
		fixtureRoot = parent;

		const { runDir } = await buildSupervisedRun(repo, fakePi, captureDir, [
			{ marker: "VF-GOOD", change: "first", exitCode: 1 },
			{ marker: "VF-MID", change: "second", exitCode: 2 },
		]);

		const manifest = await waitForVerifiedRunResult(runDir, { timeoutMs: RUN_TIMEOUT });
		assert.equal(manifest.state, "failed");
		assert.equal(manifest.result?.failure?.code, "insufficient-distinct-candidates");
		assert.equal(manifest.result?.handoff, null);
		assert.deepEqual(
			manifest.result?.attempts?.map((attempt) => attempt.outcome),
			["removed", "removed"],
		);
		const branches = assertBranchesKeptAndClaimsReleased(repo, manifest);
		assert.equal(run(repo, "show", `${branches[1]}:change.txt`), "second");
		assert.equal(run(repo, "status", "--porcelain"), "");

		const result = verifiedRunToSubagentResult(manifest, runDir, { name: "vf-run", task: "t" }, Date.now());
		assert.match(result.summary, /no winner was handed back; the attempt branches stay/);

		for (const branch of branches) assert.ok(result.summary.includes(branch), `footer names ${branch}`);

		assert.doesNotMatch(result.summary, /git -C|apply --whitespace/);
	});

	void it("captures cancelled attempts: the run is final, folders go, branches stay", async () => {
		const { repo, fakePi, captureDir, parent } = setupVerifiedRunFixture();
		fixtureRoot = parent;

		const { runDir } = await buildSupervisedRun(repo, fakePi, captureDir, [
			{ marker: "VF-GOOD", beforeMs: 30_000, change: "a" },
			{ marker: "VF-MID", beforeMs: 30_000, change: "b" },
		]);

		await waitForVerifiedRunState(runDir, "running");
		const outcome = await cancelVerifiedRun(runDir, { timeoutMs: 30_000 });
		const manifest = outcome.manifest;
		assert.equal(outcome.outcome, "cancelled");
		assert.equal(manifest.state, "cancelled");

		for (const candidate of manifest.candidates) assert.equal(candidate.settled, true, "every candidate was stopped");

		assert.equal(manifest.result?.handoff, null);
		assert.equal(manifest.result?.attempts?.length, 2, "every attempt was captured at the end");

		for (const attempt of manifest.result?.attempts ?? []) {
			assert.equal(attempt.outcome, "removed", attempt.reason ?? "");
			assert.equal(existsSync(attempt.worktree), false);
		}

		const branches = assertBranchesKeptAndClaimsReleased(repo, manifest);
		const result = verifiedRunToSubagentResult(manifest, runDir, { name: "vf-run", task: "t" }, Date.now());

		for (const branch of branches) assert.ok(result.summary.includes(branch), `footer names ${branch}`);

		assert.doesNotMatch(result.summary, /git -C|apply --whitespace/);
		assert.equal(run(repo, "status", "--porcelain"), "");
	});

	void it("keeps folders after a retryable verifier failure, through a sweep, and a retry finishes on them", async () => {
		const { repo, fakePi, captureDir, parent } = setupVerifiedRunFixture();
		fixtureRoot = parent;

		const { runDir } = await buildSupervisedRun(
			repo,
			fakePi,
			captureDir,
			[
				{ marker: "VF-GOOD", change: "good change" },
				{ marker: "VF-MID", change: "mid change" },
			],
			{ verifier: { mockVerifier: { goodMarker: "VF-GOOD", midMarker: "VF-MID", degradeForSelect: true } } },
		);

		const halted = await waitForVerifiedRunResult(runDir, { timeoutMs: RUN_TIMEOUT });
		assert.equal(halted.result?.failure?.code, "degenerate-scores");
		assert.equal(halted.result?.attempts, undefined, "not final: no final capture");

		for (const runtime of halted.candidates) {
			assert.ok(runtime.capture, `w${runtime.index} was captured when it stopped`);
		}

		assertBranchesKeptAndClaimsReleased(repo, halted);

		// The supervisor exited; the run is not final, so a sweep keeps every folder.
		await sweepRepo(repo, parent);

		for (const spec of halted.request.candidates) assert.equal(existsSync(spec.worktree), true, spec.worktree);

		retryVerifiedRunVerification(runDir, {
			verifier: { mockVerifier: { goodMarker: "VF-GOOD", midMarker: "VF-MID" } },
		});
		const retried = await waitForVerifiedRunResult(runDir, { timeoutMs: RUN_TIMEOUT });
		assert.equal(retried.state, "completed", retried.result?.failure?.message);
		assert.equal(retried.result?.handoff?.branch, retried.request.candidates[0].internalBranch);

		for (const spec of retried.request.candidates) assert.equal(existsSync(spec.worktree), false, spec.worktree);

		assertBranchesKeptAndClaimsReleased(repo, retried);
		assert.equal(run(repo, "status", "--porcelain"), "");
	});

	void it("cancels a run halted on a retryable failure: final, folders removed, branches kept, no retry", async () => {
		const { repo, fakePi, captureDir, parent } = setupVerifiedRunFixture();
		fixtureRoot = parent;

		const { runDir } = await buildSupervisedRun(
			repo,
			fakePi,
			captureDir,
			[
				{ marker: "VF-GOOD", change: "good change" },
				{ marker: "VF-MID", change: "mid change" },
			],
			{ verifier: { mockVerifier: { goodMarker: "VF-GOOD", midMarker: "VF-MID", degradeForSelect: true } } },
		);

		const halted = await waitForVerifiedRunResult(runDir, { timeoutMs: RUN_TIMEOUT });
		assert.equal(halted.result?.failure?.code, "degenerate-scores");

		const { outcome, manifest } = await cancelVerifiedRun(runDir, { timeoutMs: RUN_TIMEOUT });

		assert.equal(outcome, "cancelled");
		assert.equal(manifest.state, "cancelled");
		assert.equal(manifest.result?.failure?.code, "cancelled");
		assert.match(manifest.result?.failure?.message ?? "", /degenerate-scores/);
		assert.deepEqual(
			manifest.result?.attempts?.map((attempt) => attempt.outcome),
			["removed", "removed"],
		);

		for (const spec of manifest.request.candidates) assert.equal(existsSync(spec.worktree), false, spec.worktree);

		assertBranchesKeptAndClaimsReleased(repo, manifest);
		assert.equal(readdirCount(captureDir), 2, "no candidate ran again");
		assert.throws(() => retryVerifiedRunVerification(runDir), /not a selection-phase failure/);
	});

	void it("records the final outcome before removing folders; a replacement finishes a cleanup cut short", async () => {
		const { repo, fakePi, captureDir, parent } = setupVerifiedRunFixture();
		fixtureRoot = parent;
		const stop = installSupervisorStop(parent);
		const pathBefore = process.env.PATH;
		process.env.PATH = `${stop.binDir}:${pathBefore ?? ""}`;
		let runDir = "";
		let cut: VerifiedRunManifest;

		try {
			({ runDir } = await buildSupervisedRun(repo, fakePi, captureDir, [
				{ marker: "VF-GOOD", change: "good change" },
				{ marker: "VF-MID", change: "mid change" },
			]));

			cut = await waitForRecord(
				runDir,
				"the supervisor to stop right after its first folder removal",
				(manifest) => isTerminalRunState(manifest.state) && !isPidAlive(manifest.lease?.pid),
				RUN_TIMEOUT,
				stop.log,
			);
		} finally {
			process.env.PATH = pathBefore;
		}

		assert.equal(existsSync(stop.marker), true, "the supervisor stopped right after its first removal");
		assert.match(
			readFileSync(stop.log, "utf8"),
			new RegExp(`^stopped supervisor ${cut.lease?.pid} after: git .*worktree remove`),
		);
		assert.equal(cut.state, "completed", "the final outcome was durable before the first removal");
		assert.ok(cut.result?.handoff, "the handoff was rendered before the first removal");
		assert.equal(cut.result?.attempts, undefined, "the cleanup did not finish");
		assert.deepEqual(
			cut.request.candidates.map((spec) => existsSync(spec.worktree)),
			[false, true],
		);
		assert.equal(isVerifiedRunOrphaned(attachVerifiedRun(runDir)), true);

		respawnVerifiedSupervisor(runDir);
		const stoppedPid = cut.lease?.pid;

		// Done when the cleanup is recorded, or when the replacement exited without recording it.
		const finished = await waitForRecord(
			runDir,
			"the replacement to record the finished cleanup",
			(manifest) =>
				manifest.result?.attempts !== undefined ||
				(manifest.lease !== null && manifest.lease.pid !== stoppedPid && !isPidAlive(manifest.lease.pid)),
			REPLACEMENT_BUDGET_MS,
			stop.log,
		);

		assert.deepEqual(
			finished.result?.attempts?.map((attempt) => attempt.outcome),
			["removed", "removed"],
			supervisorLogTail(runDir),
		);
		assert.equal(finished.state, "completed");
		assert.deepEqual(finished.result?.selection, cut.result?.selection, "selection never ran again");
		assert.deepEqual(finished.result?.handoff, cut.result?.handoff);

		for (const spec of finished.request.candidates) assert.equal(existsSync(spec.worktree), false, spec.worktree);

		// Claims are released just after the record is written, and then the replacement exits.
		await waitForRecord(
			runDir,
			"the replacement to exit",
			(manifest) => !isPidAlive(manifest.lease?.pid),
			EXIT_BUDGET_MS,
			stop.log,
		);
		assertBranchesKeptAndClaimsReleased(repo, finished);
		assert.throws(() => retryVerifiedRunVerification(runDir), /already completed with a winner/);
	});

	void it("fails a run whose winner's handoff cannot be rendered with handoff-failed: final, no winner, branches kept", async () => {
		const { repo, fakePi, captureDir, parent } = setupVerifiedRunFixture();
		fixtureRoot = parent;
		// A git wrapper that refuses only the `git diff --stat` the handoff block renders; every other call is real.
		const realGit = spawnSync("sh", ["-c", "command -v git"], { encoding: "utf8" }).stdout.trim();
		const binDir = join(parent, "bin");
		mkdirSync(binDir);
		writeFileSync(
			join(binDir, "git"),
			`#!/bin/sh\ncase " $* " in *" diff --stat="*) echo "diff --stat refused by the test" >&2; exit 1;; esac\n` +
				`exec ${JSON.stringify(realGit)} "$@"\n`,
		);
		chmodSync(join(binDir, "git"), 0o755);
		const pathBefore = process.env.PATH;
		process.env.PATH = `${binDir}:${pathBefore ?? ""}`;
		let manifest: VerifiedRunManifest;
		let runDir = "";

		try {
			({ runDir } = await buildSupervisedRun(repo, fakePi, captureDir, [
				{ marker: "VF-GOOD", change: "good change" },
				{ marker: "VF-MID", change: "mid change" },
			]));
			manifest = await waitForVerifiedRunResult(runDir, { timeoutMs: RUN_TIMEOUT });
		} finally {
			process.env.PATH = pathBefore;
		}

		assert.equal(manifest.state, "failed", JSON.stringify(manifest.result?.failure));
		assert.equal(manifest.result?.ok, false);
		assert.equal(manifest.result?.failure?.code, "handoff-failed");
		assert.match(manifest.result?.failure?.message ?? "", /the verifier selected w1, but rendering the handoff/);
		assert.match(manifest.result?.failure?.message ?? "", /diff --stat refused by the test/);
		assert.equal(manifest.result?.selection, null, "no winner is reported");
		assert.equal(manifest.result?.handoff, null);

		// Final: the folders are removed after the captures; every branch stays with its saved work.
		assert.deepEqual(
			manifest.result?.attempts?.map((attempt) => attempt.outcome),
			["removed", "removed"],
		);

		for (const spec of manifest.request.candidates) assert.equal(existsSync(spec.worktree), false, spec.worktree);

		// The supervisor releases the claims after the record is written, then exits.
		await waitForRecord(
			runDir,
			"the supervisor to exit",
			(record) => !isPidAlive(record.lease?.pid),
			EXIT_BUDGET_MS,
			"",
		);
		const branches = assertBranchesKeptAndClaimsReleased(repo, manifest);
		assert.equal(run(repo, "show", `${branches[0]}:change.txt`), "good change");
		assert.equal(run(repo, "status", "--porcelain"), "", "nothing reached the parent checkout");

		const result = verifiedRunToSubagentResult(manifest, runDir, { name: "vf-run", task: "t" }, Date.now());
		assert.doesNotMatch(result.summary, /Final report for VF-GOOD|## Worktree handoff|winner handed back/);
		assert.throws(() => retryVerifiedRunVerification(runDir), /not a selection-phase failure/);
	});

	void it("refuses to resume a finalized run's candidate session with the precise error", async () => {
		const { repo, fakePi, captureDir, parent } = setupVerifiedRunFixture();
		fixtureRoot = parent;

		const { runDir } = await buildSupervisedRun(repo, fakePi, captureDir, [
			{ marker: "VF-GOOD", change: "winner change" },
			{ marker: "VF-MID", change: "mid change" },
		]);

		const manifest = await waitForVerifiedRunResult(runDir, { timeoutMs: RUN_TIMEOUT });
		const sessionFile = manifest.request.candidates[0].sessionFile;
		assert.equal(existsSync(sessionFile), true);
		process.env.PI_SUBAGENT_VF_RUN_DIR = runDir;

		try {
			await assert.rejects(
				resumeSubagentSession({ sessionFile, task: "continue" }, failFastResumeRuntime),
				(error: Error) => {
					assert.match(error.message, /cannot be resumed/);
					assert.match(error.message, /Start a new launch/);

					return true;
				},
			);
		} finally {
			delete process.env.PI_SUBAGENT_VF_RUN_DIR;
		}
	});

	void it("a replacement for a record without launch intents never starts a missing attempt again and keeps its folder", async () => {
		const { fakePi, captureDir, parent } = setupVerifiedRunFixture();
		fixtureRoot = parent;
		const fixture = await provisionAttemptRun("vf-replace-unknown", 2);
		extraRoots.push(fixture.outer);
		const { manifest, runDir } = fixture;
		const folder = manifest.request.candidates[0].worktree;
		scriptAttempts(manifest, fakePi, captureDir);
		// A version-4 record from a writer without launch intents, and no runtime entry: nothing proves an attempt never started.
		delete manifest.launchIntents;
		writeVerifiedRunManifest(runDir, manifest);

		// The predecessor's child of w1 still runs in its folder, but its PID never reached the record.
		const original = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000);"], {
			cwd: folder,
			detached: true,
			stdio: "ignore",
		});

		const originalPid = original.pid;

		assert.ok(originalPid, "the original child started");
		original.unref();
		adoptFixtureGroup(originalPid);
		// The predecessor is gone, so its claims are free.
		assert.deepEqual(await releaseAttemptClaims(fixture.claims), []);

		respawnVerifiedSupervisor(runDir);
		const finished = await waitForVerifiedRunResult(runDir, { timeoutMs: RUN_TIMEOUT });

		assert.deepEqual(readdirSync(captureDir), [], "no attempt was started again");
		assert.equal(isPidAlive(originalPid), true, "the original child still runs");
		assert.equal(existsSync(folder), true, "the folder of the original child stays");
		assert.deepEqual(
			finished.result?.attempts?.map((attempt) => attempt.outcome),
			["kept", "kept"],
			JSON.stringify(finished.result),
		);

		for (const runtime of finished.candidates) {
			assert.match(runtime.error ?? "", /whether its process started is unknown/);
			assert.equal(runtime.capture, undefined, `w${runtime.index} was not captured`);
		}
	});

	void it("delivers the cancellation of an already delivered halted run exactly once", async () => {
		const { repo, fakePi, captureDir, parent } = setupVerifiedRunFixture();
		fixtureRoot = parent;
		const artifactRoot = createTestDir();
		extraRoots.push(artifactRoot);
		process.env.PI_ARTIFACT_PROJECT_ROOT = artifactRoot;

		const { runDir } = await buildSupervisedRun(
			repo,
			fakePi,
			captureDir,
			[
				{ marker: "VF-GOOD", change: "good change" },
				{ marker: "VF-MID", change: "mid change" },
			],
			{
				baseDir: verifiedRunsBaseDir(repo),
				parentSessionId: "session-origin",
				verifier: { mockVerifier: { goodMarker: "VF-GOOD", midMarker: "VF-MID", degradeForSelect: true } },
			},
		);

		const halted = await waitForVerifiedRunResult(runDir, { timeoutMs: RUN_TIMEOUT });
		assert.equal(halted.result?.failure?.code, "degenerate-scores");
		const { messages, sink } = captureSink();

		const adopt = async () =>
			(await adoptVerifiedRuns(sink, repo, { sessionId: "session-origin" })).find((entry) => entry.runDir === runDir)
				?.action;

		assert.equal(await adopt(), "delivered", "the halted failure reaches the origin");
		assert.equal(messages.length, 1);

		const { manifest } = await cancelVerifiedRun(runDir, { timeoutMs: RUN_TIMEOUT });
		assert.equal(manifest.state, "cancelled");
		assert.equal(await adopt(), "delivered", "the cancelled outcome is a new result for the origin");
		assert.equal(messages.length, 2);
		assert.match(messages[1], /cancelled/);
		assert.equal(await adopt(), "already-delivered");
		assert.equal(messages.length, 2, "the cancelled outcome is delivered exactly once");
	});
});
