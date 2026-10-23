import { existsSync, mkdirSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { afterEach, describe, it } from "node:test";
import { getPackagedCriteriaDir } from "../../src/vf/criteria.ts";
import { retryVerifiedRunVerification, waitForVerifiedRunResult } from "../../src/vf/run/client.ts";
import {
	acquireVerifiedRunDeliveryLease,
	readVerifiedRunManifest,
	verifiedRunFilePaths,
	type VerifiedRunManifest,
} from "../../src/vf/run/types.ts";
import { defaultVerifierCachePath, runVerifierProbe, runVerifierSelect } from "../../src/vf/verifier/bridge.ts";
import { VerifierBridgeError } from "../../src/vf/verifier/bridge-contract.ts";
import { assert, createTestDir, sleep } from "../support/index.ts";
import {
	buildSupervisedRun,
	gitRun as run,
	setupVerifiedRunFixture as setupFixture,
} from "../support/verified-runs.ts";

/**
 * Ticket 06 — capability gate, degenerate-score halt, equivalence, retry.
 *
 * Bridge-level tests drive the REAL runner.py inside the managed venv with
 * the mock backend (no live API key). Supervisor-level tests run the REAL
 * detached supervisor over REAL git worktrees. The real-DeepSeek canary runs
 * only when DEEPSEEK_API_KEY is present.
 */

const RUN_TIMEOUT = 120_000;

let fixtureRoot = "";

afterEach(() => {
	if (fixtureRoot) {
		rmSync(fixtureRoot, { recursive: true, force: true });
		fixtureRoot = "";
	}
});

void describe("verifier capability probe (bridge)", () => {
	const criteriaPath = join(getPackagedCriteriaDir(), "generic.md");

	void it("passes a discriminating logprob-capable backend and reports coverage + canary", async () => {
		const probe = await runVerifierProbe({
			model: "deepseek-v4-flash",
			thinking: null,
			criteriaPath,
			mockVerifier: { goodMarker: "CANARY-GOOD" },
		});

		assert.equal(probe.kind, "probe");
		assert.equal(probe.model, "deepseek-v4-flash", "model echo");
		assert.ok(probe.coverage.scoreA.length >= 3, `score_A covers ${probe.coverage.scoreA.length} A-T letters`);
		assert.ok(probe.coverage.scoreB.length >= 3, `score_B covers ${probe.coverage.scoreB.length} A-T letters`);
		assert.ok(probe.canary.goodScore > probe.canary.badScore, "good trace outranks bad trace");
		assert.ok(probe.canary.margin > 0.5);
		assert.equal(probe.usage.calls, 1, "exactly one backend call");
	});

	void it("fails a logprob-less backend before any candidate launches", async () => {
		await assert.rejects(
			runVerifierProbe({
				model: "deepseek-v4-flash",
				criteriaPath,
				mockVerifier: { goodMarker: "CANARY-GOOD", stripLogprobs: true },
			}),
			(error: VerifierBridgeError) => {
				assert.equal(error.kind, "capability");
				assert.match(error.message, /no A-T score-token logprobs/);
				assert.equal(error.exitCode, 6);

				return true;
			},
		);
	});

	void it("fails a flat backend: the canary cannot rank good over bad", async () => {
		await assert.rejects(
			runVerifierProbe({ model: "deepseek-v4-flash", criteriaPath, mockVerifier: { flatScores: true } }),
			(error: VerifierBridgeError) => {
				assert.equal(error.kind, "capability");
				assert.match(error.message, /canary failed/);

				return true;
			},
		);
	});

	void it("halts selection on a flat score distribution without a winner", async () => {
		const dir = createTestDir();
		await assert.rejects(
			runVerifierSelect({
				problem: "probe problem",
				candidates: ["[Command] echo VF-GOOD\n[Output] VF-GOOD", "[Command] echo mid\n[Output] mid"],
				criteriaPath,
				model: "deepseek-v4-flash",
				cachePath: join(dir, "cache.json"),
				mockVerifier: { goodMarker: "VF-GOOD", flatScores: true },
			}),
			(error: VerifierBridgeError) => {
				assert.equal(error.kind, "degenerate-scores");
				assert.match(error.message, /flat score distribution/);

				return true;
			},
		);
	});

	const maybeLiveIt = process.env.DEEPSEEK_API_KEY ? it : it.skip;
	void maybeLiveIt("probes the real DeepSeek backend: A-T coverage + canary pass (live)", async () => {
		const probe = await runVerifierProbe({ model: "deepseek-v4-flash", criteriaPath, env: {} });
		assert.ok(probe.coverage.scoreA.length >= 3, `score_A covers ${probe.coverage.scoreA.length} A-T letters`);
		assert.ok(probe.coverage.scoreB.length >= 3);
		assert.ok(probe.canary.goodScore > probe.canary.badScore, "obviously-good outranks obviously-bad");
		assert.equal(probe.usage.calls, 1);
	});
});

void describe("capability gate + degenerate halt (live supervisor)", () => {
	void it("fails the run before any candidate launches when the backend is logprob-less", async () => {
		const { repo, fakePi, captureDir, parent } = setupFixture();
		fixtureRoot = parent;

		const { runDir } = await buildSupervisedRun(
			repo,
			fakePi,
			captureDir,
			[
				{ marker: "VF-GOOD", change: "a" },
				{ marker: "VF-MID", change: "b" },
			],
			{ verifier: { mockVerifier: { goodMarker: "VF-GOOD", midMarker: "VF-MID", stripLogprobs: true } } },
		);

		// The supervisor spawns detached: it must lead its own process group so it
		// survives parent quit (module contract of startVerifiedRun).
		// Bounded poll for the detached supervisor's lease; each read follows the previous sleep.
		const readLeasePid = (): number => readVerifiedRunManifest(runDir).lease?.pid ?? 0;

		const pollLeasePid = async (remaining: number): Promise<number> => {
			const pid = readLeasePid();

			if (pid > 0 || remaining <= 1) return pid;

			await sleep(20);

			return pollLeasePid(remaining - 1);
		};

		const supervisorPid = await pollLeasePid(100);

		assert.ok(supervisorPid > 0, "the supervisor claimed the run lease");
		let leadsOwnGroup = false;

		try {
			process.kill(-supervisorPid, 0);
			leadsOwnGroup = true;
		} catch {
			leadsOwnGroup = false;
		}

		assert.ok(leadsOwnGroup, "the supervisor must lead its own process group (detached spawn)");

		const manifest = await waitForVerifiedRunResult(runDir, { timeoutMs: RUN_TIMEOUT });
		assert.equal(manifest.state, "failed");
		assert.equal(manifest.result?.failure?.code, "capability");
		assert.match(manifest.result?.failure?.message ?? "", /no A-T score-token logprobs/);
		assert.equal(manifest.candidates.length, 0, "no candidate ever spawned");
		assert.deepEqual(readdirSync(captureDir), [], "no candidate process ran");
		// The parent made the attempt worktrees before the supervisor started (decision 16); the
		// failed probe made the run final, so the untouched attempts were captured and removed.
		assert.deepEqual(
			manifest.result?.attempts?.map((attempt) => attempt.outcome),
			["removed", "removed"],
		);

		for (const spec of manifest.request.candidates) {
			assert.equal(existsSync(spec.worktree), false, spec.worktree);
			assert.equal(
				run(repo, "rev-parse", `refs/heads/${spec.internalBranch}`),
				manifest.request.launchSnapshot?.commit,
				`the untouched attempt branch ${spec.internalBranch} stays at the launch snapshot`,
			);
		}

		assert.equal(run(repo, "status", "--porcelain"), "");
		// A pre-candidate failure cannot be retried as a verification retry.
		assert.throws(() => retryVerifiedRunVerification(runDir), /not a selection-phase failure/);
	});

	void it("gives a verifier failure before any attempt started the code probe-failed, which is final", async () => {
		const { repo, fakePi, captureDir, parent } = setupFixture();
		fixtureRoot = parent;

		// The criteria file is gone by the time the supervisor probes: the
		// bridge reports a verifier failure, whose code would be retryable
		// after the attempts ran. With no attempt started, a retry has nothing
		// to re-rank, so the run must be final.
		const { runDir } = await buildSupervisedRun(
			repo,
			fakePi,
			captureDir,
			[
				{ marker: "VF-GOOD", change: "a" },
				{ marker: "VF-MID", change: "b" },
			],
			{ verifier: { criteriaPath: join(parent, "deleted-criteria.md") } },
		);

		const manifest = await waitForVerifiedRunResult(runDir, { timeoutMs: RUN_TIMEOUT });
		assert.equal(manifest.state, "failed");
		assert.equal(manifest.result?.failure?.code, "probe-failed");
		assert.match(manifest.result?.failure?.message ?? "", /criteria file not found/);
		assert.doesNotMatch(manifest.result?.failure?.message ?? "", /retryVerifiedRunVerification/);
		assert.equal(manifest.candidates.length, 0, "no attempt ever started");
		assert.deepEqual(readdirSync(captureDir), [], "no candidate process ran");
		// Final: the attempts were captured and their folders removed; the branches stay.
		assert.deepEqual(
			manifest.result?.attempts?.map((attempt) => attempt.outcome),
			["removed", "removed"],
		);

		for (const spec of manifest.request.candidates) {
			assert.equal(existsSync(spec.worktree), false, spec.worktree);
			assert.match(run(repo, "rev-parse", `refs/heads/${spec.internalBranch}`), /^[0-9a-f]{40}$/);
		}

		assert.throws(() => retryVerifiedRunVerification(runDir), /not a selection-phase failure/);
	});

	void it("halts a runtime flat-score distribution without a winner and preserves artifacts", async () => {
		const { repo, fakePi, captureDir, parent } = setupFixture();
		fixtureRoot = parent;

		const { runDir } = await buildSupervisedRun(
			repo,
			fakePi,
			captureDir,
			[
				{ marker: "VF-GOOD", change: "good change" },
				{ marker: "VF-MID", change: "mid change" },
				{ marker: "", change: "plain change" },
			],
			// The backend discriminates for the probe and goes flat for the
			// tournament: a proxy that degraded after preflight.
			{ verifier: { mockVerifier: { goodMarker: "VF-GOOD", midMarker: "VF-MID", degradeForSelect: true } } },
		);

		const manifest = await waitForVerifiedRunResult(runDir, { timeoutMs: RUN_TIMEOUT });
		assert.equal(manifest.state, "failed");
		assert.equal(manifest.result?.ok, false);
		assert.equal(manifest.result?.selection, null, "no winner on a flat distribution");
		assert.equal(manifest.result?.failure?.code, "degenerate-scores");
		assert.match(manifest.result?.failure?.message ?? "", /retryVerifiedRunVerification/);
		// Traces and candidate copies are preserved for the retry.
		assert.equal(manifest.result?.artifacts.traces.length, 3);

		for (const trace of manifest.result?.artifacts.traces ?? []) {
			assert.equal(existsSync(trace), true, `trace preserved: ${trace}`);
		}

		for (const spec of manifest.request.candidates) {
			assert.equal(existsSync(spec.worktree), true, `worktree retained: ${spec.worktree}`);
		}

		assert.ok(
			run(repo, "show-ref", "--verify", `refs/heads/${manifest.request.candidates[0].internalBranch}`).length > 0,
			"attempt branch retained",
		);
		assert.equal(existsSync(defaultVerifierCachePath(runDir)), true, "halted attempt wrote its cache");
		assert.equal(run(repo, "status", "--porcelain"), "");
	});

	void it("retries verification over preserved traces, purges the poisoned cache, and selects a winner", async () => {
		const { repo, fakePi, captureDir, parent } = setupFixture();
		fixtureRoot = parent;

		const { runDir, runId } = await buildSupervisedRun(
			repo,
			fakePi,
			captureDir,
			[
				{ marker: "VF-GOOD", change: "good change" },
				{ marker: "VF-MID", change: "mid change" },
				{ marker: "", change: "plain change" },
			],
			{ verifier: { mockVerifier: { goodMarker: "VF-GOOD", midMarker: "VF-MID", degradeForSelect: true } } },
		);

		const halted = await waitForVerifiedRunResult(runDir, { timeoutMs: RUN_TIMEOUT });
		assert.equal(halted.result?.failure?.code, "degenerate-scores");
		// A prior delivery claim must not swallow the retry outcome.
		const paths = verifiedRunFilePaths(runDir);
		writeFileSync(paths.deliveryClaim, `${JSON.stringify({ pid: -1, claimedAt: "2026-08-22T00:00:00Z" })}\n`);
		// The failure itself may already have been delivered: its receipt and
		// lease must not block the retry's new deliverable result either.
		writeFileSync(
			paths.deliveryReceipt,
			`${JSON.stringify({ sessionId: "session-origin", deliveryId: `${runId}-g1`, digest: "x", deliveredAt: "2026-08-22T00:00:00Z" })}\n`,
		);
		writeFileSync(
			paths.deliveryLease,
			`${JSON.stringify({ sessionId: "session-origin", pid: -1, generation: 1, deliveryId: `${runId}-g1`, acquiredAt: "2026-08-22T00:00:00Z" })}\n`,
		);
		retryVerifiedRunVerification(runDir, {
			verifier: { mockVerifier: { goodMarker: "VF-GOOD", midMarker: "VF-MID" } },
		});
		assert.equal(existsSync(paths.deliveryClaim), false, "delivery re-armed for the retry outcome");
		assert.equal(existsSync(paths.deliveryReceipt), false, "receipt purged: the retry rotates the deliverable");
		assert.equal(existsSync(paths.deliveryLease), false, "stale lease purged with its generation");
		const retried = await waitForVerifiedRunResult(runDir, { timeoutMs: RUN_TIMEOUT });
		assert.equal(retried.state, "completed", retried.result?.failure?.message);
		assert.equal(retried.result?.ok, true);
		assert.equal(retried.result?.selection?.winnerIndex, 1, "VF-GOOD candidate wins after the retry");
		// The retry re-ranked frozen traces: exactly N candidate spawns ever.
		assert.equal(readdirSync(captureDir).length, 3);
		// Decision 16: the retry's winner is handed back on its branch; nothing is staged.
		assert.equal(retried.result?.apply, null);
		assert.equal(retried.result?.handoff?.branch, retried.request.candidates[0].internalBranch);
		assert.equal(run(repo, "status", "--porcelain"), "");

		for (const spec of retried.request.candidates) {
			assert.equal(existsSync(spec.worktree), false, `worktree removed once the run is final: ${spec.worktree}`);
		}

		// A completed run has nothing left to retry.
		assert.throws(() => retryVerifiedRunVerification(runDir), /already completed/);
		// The rotated result delivers under a new generation-scoped id.
		const lease = acquireVerifiedRunDeliveryLease(runDir, { sessionId: "session-origin" });
		assert.equal(lease.acquired, true);
		assert.equal(lease.deliveryId, `${runId}-g2`);
	});

	void it("retries a never-delivered run whose rotation targets are absent", async () => {
		const { repo, fakePi, captureDir, parent } = setupFixture();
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

		// This run was never delivered: the rotation targets do not exist, and
		// the retry must tolerate their absence instead of throwing on them.
		const paths = verifiedRunFilePaths(runDir);

		for (const artifact of [paths.deliveryClaim, paths.deliveryReceipt, paths.deliveryLease]) {
			assert.equal(existsSync(artifact), false, `${artifact} must be absent before the retry`);
		}

		retryVerifiedRunVerification(runDir, {
			verifier: { mockVerifier: { goodMarker: "VF-GOOD", midMarker: "VF-MID" } },
		});

		const retried = await waitForVerifiedRunResult(runDir, { timeoutMs: RUN_TIMEOUT });
		assert.equal(retried.state, "completed", retried.result?.failure?.message);
		assert.equal(retried.result?.ok, true);
		assert.equal(retried.result?.selection?.winnerIndex, 1, "VF-GOOD candidate wins after the retry");
	});

	void it("reports identical candidates as equivalent, not as a backend failure", async () => {
		const { repo, fakePi, captureDir, parent } = setupFixture();
		fixtureRoot = parent;

		const { runDir } = await buildSupervisedRun(repo, fakePi, captureDir, [
			{ marker: "VF-GOOD", change: "identical" },
			{ marker: "VF-GOOD", change: "identical" },
			{ marker: "VF-MID", change: "different" },
		]);

		const manifest = await waitForVerifiedRunResult(runDir, { timeoutMs: RUN_TIMEOUT });
		assert.equal(manifest.state, "completed", manifest.result?.failure?.message);
		const selection = manifest.result?.selection;
		assert.equal(selection?.distinctCandidates, 2);
		assert.deepEqual(selection?.collapsed, [2], "w2 collapsed onto w1");
		assert.deepEqual(selection?.equivalences, [{ candidate: 2, equivalentTo: 1 }]);
		assert.equal(selection?.ranking.length, 2, "only distinct candidates are ranked");
	});

	void it("names equivalence when every candidate collapsed into one distinct outcome", async () => {
		const { repo, fakePi, captureDir, parent } = setupFixture();
		fixtureRoot = parent;

		const { runDir } = await buildSupervisedRun(repo, fakePi, captureDir, [
			{ marker: "VF-GOOD", change: "identical" },
			{ marker: "VF-GOOD", change: "identical" },
		]);

		const manifest = await waitForVerifiedRunResult(runDir, { timeoutMs: RUN_TIMEOUT });
		assert.equal(manifest.state, "failed");
		assert.equal(manifest.result?.failure?.code, "insufficient-distinct-candidates");
		assert.match(manifest.result?.failure?.message ?? "", /made the same code and report/);
	});
});

function retriableManifest(
	runDir: string,
	overrides: Partial<VerifiedRunManifest> = {},
	firstCandidateSettled = true,
): VerifiedRunManifest {
	return {
		version: 4,
		runId: basename(runDir),
		createdAt: new Date().toISOString(),
		updatedAt: new Date().toISOString(),
		state: "failed",
		leaseId: "lease-test",
		lease: null,
		request: {
			kind: "verified-fanout",
			name: "vf-worker",
			title: "VF retry guard fixture",
			piCommand: process.execPath,
			piCommandArgs: [],
			taskArtifact: join(runDir, "task.md"),
			taskPrompt: "do the thing",
			sourceRepo: runDir,
			baseCommit: "0".repeat(40),
			agent: "vf-worker",
			candidateCount: 1,
			candidates: [
				{
					index: 1,
					sessionFile: join(runDir, "c1.session.jsonl"),
					worktree: join(runDir, "wt-c1"),
					internalBranch: "vf/internal-c1",
					args: [],
					env: {},
					launchEntryCount: 0,
				},
			],
			verifier: { model: "m", thinking: null, env: {}, criteriaPath: join(runDir, "criteria.md") },
			env: {},
			parentSessionId: null,
			createdAt: new Date().toISOString(),
		},
		candidates: [
			{
				index: 1,
				pid: null,
				pgid: 0,
				startedAt: new Date().toISOString(),
				exitCode: 0,
				exitSignal: null,
				settled: firstCandidateSettled,
			},
		],
		result: {
			ok: false,
			selection: null,
			failure: { code: "verifier-failed", message: "verifier exploded" },
			apply: null,
			artifacts: { traces: ["traces/1.txt"], report: "report.md", ranking: "ranking.json" },
			elapsedMs: 1,
			finishedAt: new Date().toISOString(),
		},
		...overrides,
	};
}

function makeRunDir(name: string): string {
	const runDir = join(createTestDir(), name);
	mkdirSync(runDir, { recursive: true });
	writeFileSync(join(runDir, "c1.session.jsonl"), "");
	writeFileSync(join(runDir, "wt-c1"), "");

	return runDir;
}

void describe("verification retry guards (manifest-only)", () => {
	void it("retry refuses a run that is not terminal yet", () => {
		const runDir = makeRunDir("retry-still-running");
		writeFileSync(
			join(runDir, "manifest.json"),
			`${JSON.stringify(retriableManifest(runDir, { state: "verifying" }), null, "\t")}\n`,
		);
		assert.throws(() => retryVerifiedRunVerification(runDir), /is still verifying/);
	});

	void it("retry refuses when a candidate never settled: retries re-rank, never re-run", () => {
		const runDir = makeRunDir("retry-unsettled");
		const manifest = retriableManifest(runDir, {}, false);
		writeFileSync(join(runDir, "manifest.json"), `${JSON.stringify(manifest, null, "\t")}\n`);
		assert.throws(() => retryVerifiedRunVerification(runDir), /never re-runs candidates/);
	});

	void it("retry refuses when preserved candidate artifacts are gone", () => {
		const runDir = makeRunDir("retry-artifacts");
		const manifest = retriableManifest(runDir);
		writeFileSync(join(runDir, "manifest.json"), `${JSON.stringify(manifest, null, "\t")}\n`);
		rmSync(join(runDir, "c1.session.jsonl"));
		assert.throws(() => retryVerifiedRunVerification(runDir), /c1\.session\.jsonl.* is gone/);
		writeFileSync(join(runDir, "c1.session.jsonl"), "");
		rmSync(join(runDir, "wt-c1"));
		assert.throws(() => retryVerifiedRunVerification(runDir), /wt-c1.* is gone/);
	});

	void it("retry keeps the non-empty model and criteriaPath rules for overrides", () => {
		const runDir = makeRunDir("retry-override");
		writeFileSync(join(runDir, "manifest.json"), `${JSON.stringify(retriableManifest(runDir), null, "\t")}\n`);
		assert.throws(
			() => retryVerifiedRunVerification(runDir, { verifier: { model: "   " } }),
			/must keep a non-empty model and criteriaPath/,
		);
	});
});
