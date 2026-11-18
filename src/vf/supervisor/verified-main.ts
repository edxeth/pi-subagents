import { spawn, type ChildProcess } from "node:child_process";
import { existsSync, rmSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import type { Claim } from "../../worktree/record.ts";
import { isPidAlive } from "../../runtime/pid-liveness.ts";
import {
	captureStoppedAttempts,
	finalizeAttempts,
	ownAttemptClaims,
	releaseAttemptClaims,
	requireLaunchSnapshot,
	settleUnknownLaunches,
	winnerHandoff,
} from "./attempt-worktrees.ts";
import { runVerifierProbe } from "../verifier/bridge.ts";
import { VerifierBridgeError } from "../verifier/bridge-contract.ts";
import { isFinalCleanupPending, isRetryableFailureCode, isVerifiedRunFinal } from "../run/run-finality.ts";
import {
	collapseDuplicates,
	failureResult,
	selectWinner,
	settleCandidates,
	writeResultArtifacts,
	writeTraceArtifacts,
	SettleAbort,
} from "./verified-settle.ts";
import {
	isCandidateGroupAlive,
	isLegacyVerifiedRun,
	isTerminalRunState,
	readVerifiedRunManifest,
	verifiedRunFilePaths,
	writeVerifiedRunManifest,
	type VerifiedRunManifest,
	type VerifiedRunResult,
	type VerifiedRunState,
} from "../run/types.ts";

const TICK_MS = 250;

const HEARTBEAT_MS = 5000;

const KILL_GRACE_MS = 5000;

const CLAIM_TIMEOUT_MS = 60_000;

const STOP_PROOF_TIMEOUT_MS = 10_000;

function log(runDir: string, message: string) {
	const { supervisorLog } = verifiedRunFilePaths(runDir);
	writeFileSync(supervisorLog, `[verified-supervisor ${new Date().toISOString()}] ${message}\n`, { flag: "a" });
}

function fail(message: string, code = 2): never {
	process.stderr.write(`[verified-supervisor] ${message}\n`);
	process.exit(code);
}

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

const [runDir, leaseId] = process.argv.slice(2);

if (!runDir || !leaseId) {
	fail(`usage: ${basename(process.argv[1] ?? "verified-main.ts")} <runDir> <leaseId>`);
}

let manifest: VerifiedRunManifest;

try {
	manifest = readVerifiedRunManifest(runDir);
} catch (error) {
	fail(`cannot read manifest: ${error instanceof Error ? error.message : String(error)}`);
}

const cleanupOnly = !isLegacyVerifiedRun(manifest) && isFinalCleanupPending(manifest);

if (isTerminalRunState(manifest.state) && !cleanupOnly) {
	log(runDir, `run ${manifest.runId} already ${manifest.state}; nothing to own`);
	process.exit(0);
}

if (isLegacyVerifiedRun(manifest)) {
	fail(`run ${manifest.runId} has run-record version ${manifest.version}; this supervisor drives only version 4 runs`);
}

if (manifest.leaseId !== leaseId) {
	fail(`lease mismatch: manifest expects lease ${manifest.leaseId}, got ${leaseId}`, 5);
}

if (manifest.lease && manifest.lease.pid !== process.pid && isPidAlive(manifest.lease.pid)) {
	fail(`another supervisor (pid ${manifest.lease.pid}) still owns this run`, 5);
}

const runStartedAt = Date.now();

manifest.lease = {
	pid: process.pid,
	label: basename(process.execPath).replace(/\.exe$/, ""),
	startedAt: new Date().toISOString(),
	heartbeatAt: new Date().toISOString(),
};

writeVerifiedRunManifest(runDir, manifest);

log(runDir, `claimed run ${manifest.runId} (pid ${process.pid})`);

rmSync(verifiedRunFilePaths(runDir).careLease, { force: true });

const children = new Map<number, ChildProcess>();

const exits = new Map<number, { code: number | null; signal: string | null }>();

const claims = new Map<number, Claim>();

function killGroup(pgid: number, signal: NodeJS.Signals) {
	try {
		process.kill(-pgid, signal);
	} catch {}
}

async function killAllCandidates() {
	const graceDeadline = Date.now() + KILL_GRACE_MS;

	for (const candidate of manifest.candidates) {
		if (isCandidateGroupAlive(candidate.pgid)) killGroup(candidate.pgid, "SIGTERM");
	}

	while (Date.now() < graceDeadline) {
		if (!manifest.candidates.some((candidate) => isCandidateGroupAlive(candidate.pgid))) return;
		// oxlint-disable-next-line no-await-in-loop -- poll: each liveness check must follow the previous sleep.
		await sleep(100);
	}

	for (const candidate of manifest.candidates) {
		if (isCandidateGroupAlive(candidate.pgid)) killGroup(candidate.pgid, "SIGKILL");
	}
}

function spawnCandidates() {
	const request = manifest.request;
	const specs = request.candidates;
	const recorded = new Set(manifest.candidates.map((candidate) => candidate.index));

	for (const spec of specs) {
		if (recorded.has(spec.index)) continue;

		if (!existsSync(spec.worktree)) {
			fail(`candidate worktree missing before spawn: ${spec.worktree}`);
		}

		manifest.launchIntents = [...(manifest.launchIntents ?? []), spec.index];
		writeVerifiedRunManifest(runDir, manifest);

		const child = spawn(request.piCommand, [...request.piCommandArgs, ...spec.args], {
			cwd: join(spec.worktree, requireLaunchSnapshot(manifest).relativeCwd),
			detached: true,
			stdio: ["ignore", "ignore", "ignore"],
			env: { ...request.env, ...spec.env },
		});

		const pid = child.pid;

		if (!pid) fail(`candidate w${spec.index} spawn returned no pid`);
		children.set(spec.index, child);
		child.on("exit", (code, signal) => {
			exits.set(spec.index, { code, signal: signal ?? null });
		});
		child.on("error", (error) => {
			exits.set(spec.index, { code: null, signal: null });
			log(runDir, `candidate w${spec.index} spawn error: ${error.message}`);
			const record = manifest.candidates.find((candidate) => candidate.index === spec.index);

			if (record) record.error = `spawn failed: ${error.message}`;
		});
		child.unref();
		manifest.candidates.push({
			index: spec.index,
			pid,
			pgid: pid,
			startedAt: new Date().toISOString(),
			exitCode: null,
			exitSignal: null,
			settled: false,
		});
		writeVerifiedRunManifest(runDir, manifest);
		log(runDir, `spawned candidate w${spec.index} pid ${pid} in ${spec.worktree}`);
	}
}

function buildCapabilityProbePayload(verifier: VerifiedRunManifest["request"]["verifier"]) {
	return {
		model: verifier.model,
		thinking: verifier.thinking,
		criteriaPath: verifier.criteriaPath,
		env: verifier.env,
		mockVerifier: verifier.mockVerifier ?? null,
	};
}

async function gateVerifierCapability() {
	if (manifest.candidates.length > 0) return null;

	const probe = await runVerifierProbe(buildCapabilityProbePayload(manifest.request.verifier), {
		cwd: runDir,
		signal: verifyAbort.signal,
	});

	log(
		runDir,
		`capability probe passed: model=${probe.model} ${probe.coverage.scoreA.length} A-T letters at <score_A>, canary ${probe.canary.goodScore.toFixed(3)} > ${probe.canary.badScore.toFixed(3)}`,
	);

	return { coverage: probe.coverage.scoreA, canary: probe.canary } satisfies {
		coverage: string[];
		canary: { goodScore: number; badScore: number };
	} | null;
}

function persistCandidateExits() {
	let dirty = false;

	for (const candidate of manifest.candidates) {
		const exit = exits.get(candidate.index);

		if (exit && !candidate.settled) {
			candidate.exitCode = exit.code;
			candidate.exitSignal = exit.signal;
			candidate.settled = true;
			dirty = true;
		}

		if (!candidate.settled && candidate.pid !== null && !isCandidateGroupAlive(candidate.pgid)) {
			candidate.settled = true;
			candidate.exitCode = null;
			dirty = true;
		}
	}

	if (dirty) writeVerifiedRunManifest(runDir, manifest);
}

function allSettled() {
	return manifest.candidates.length > 0 && manifest.candidates.every((candidate) => candidate.settled);
}

let cancelled = false;

const verifyAbort = new AbortController();

let lastHeartbeat = Date.now();

let preservedTraceArtifacts: string[] = [];

process.on("SIGTERM", () => {
	cancelled = true;
	verifyAbort.abort();
});

process.on("SIGINT", () => {
	cancelled = true;
	verifyAbort.abort();
});

function startWatchdog() {
	const interval = setInterval(() => {
		void (async () => {
			if (!cancelled && existsSync(verifiedRunFilePaths(runDir).cancelSentinel)) {
				cancelled = true;
				log(runDir, "cancel observed during verification");
				verifyAbort.abort();
			}

			const current = safeReadManifest();

			if (current && (current.leaseId !== manifest.leaseId || (current.lease && current.lease.pid !== process.pid))) {
				log(runDir, "lease lost during verification; aborting selection");
				verifyAbort.abort();
			}

			if (Date.now() - lastHeartbeat >= HEARTBEAT_MS) {
				lastHeartbeat = Date.now();

				if (manifest.lease) manifest.lease.heartbeatAt = new Date().toISOString();
				writeVerifiedRunManifest(runDir, manifest);
			}
		})();
	}, TICK_MS);

	return () => clearInterval(interval);
}

function verifierFailureCode(error: VerifierBridgeError) {
	if (["capability", "credentials", "degenerate-scores", "comparison-count", "cache"].includes(error.kind)) {
		return error.kind;
	}

	return "verifier-failed";
}

if (cleanupOnly) {
	log(runDir, `run ${manifest.runId} is ${manifest.state}; finishing the attempt cleanup a predecessor began`);

	try {
		await ownAttemptClaims(manifest, claims, CLAIM_TIMEOUT_MS);
		await finishAttemptCleanup();
	} catch (error) {
		log(runDir, `finishing the attempt cleanup failed: ${error instanceof Error ? error.message : String(error)}`);
	}

	await exitReleasingClaims();
}

try {
	const stopWatchdog = startWatchdog();
	await ownAttemptClaims(manifest, claims, CLAIM_TIMEOUT_MS);

	if (settleUnknownLaunches(manifest) > 0) {
		log(
			runDir,
			"attempts that may have started without a recorded process are settled without a capture and not spawned again",
		);
		writeVerifiedRunManifest(runDir, manifest);
	}

	await gateVerifierCapability();
	spawnCandidates();
	manifest.state = "running";
	writeVerifiedRunManifest(runDir, manifest);

	while (!allSettled()) {
		// oxlint-disable-next-line no-await-in-loop -- sequential supervisor tick.
		await sleep(TICK_MS);

		if (cancelled || existsSync(verifiedRunFilePaths(runDir).cancelSentinel)) {
			cancelled = true;
			log(runDir, "cancel observed; killing candidates");
			// oxlint-disable-next-line no-await-in-loop -- sequential supervisor tick; the process exits after this.
			await killAllCandidates();

			for (const candidate of manifest.candidates) {
				if (!candidate.settled) {
					candidate.settled = true;
					candidate.exitSignal = "SIGTERM";
				}
			}

			log(runDir, "run cancelled");
			// oxlint-disable-next-line no-await-in-loop -- sequential supervisor tick; the process exits after this.
			await endRun(
				"cancelled",
				failureResult(runStartedAt, "cancelled", `run ${manifest.runId} cancelled before selection`),
				null,
			);
		}

		const current = safeReadManifest();

		if (!current) continue;

		if (isTerminalRunState(current.state)) process.exit(0);

		if (current.leaseId !== manifest.leaseId || (current.lease && current.lease.pid !== process.pid)) {
			// oxlint-disable-next-line no-await-in-loop -- sequential supervisor tick; the process exits after this.
			await killAllCandidates();
			fail("lease lost: another supervisor took over this run", 5);
		}

		if (Date.now() - lastHeartbeat >= HEARTBEAT_MS) {
			lastHeartbeat = Date.now();

			if (manifest.lease) manifest.lease.heartbeatAt = new Date().toISOString();
			writeVerifiedRunManifest(runDir, manifest);
		}

		persistCandidateExits();
	}

	await captureStoppedAttempts(manifest, STOP_PROOF_TIMEOUT_MS);
	manifest.state = "verifying";
	writeVerifiedRunManifest(runDir, manifest);

	const settled = settleCandidates(manifest);
	const { distinct, collapsed, equivalences } = collapseDuplicates(settled);
	const traceArtifacts = writeTraceArtifacts(runDir, settled);
	preservedTraceArtifacts = traceArtifacts;
	log(runDir, `settled: ${distinct.length} distinct completed (${collapsed.length} collapsed) of ${settled.length}`);

	if (equivalences.length > 0) {
		log(
			runDir,
			`equivalent candidates (identical tree + report): ${equivalences.map((e) => `w${e.candidate}=w${e.equivalentTo}`).join(", ")}`,
		);
	}

	let selection: Awaited<ReturnType<typeof selectWinner>>["selection"];
	let response: Awaited<ReturnType<typeof selectWinner>>["response"];

	try {
		({ selection, response } = await selectWinner(manifest, runDir, distinct, collapsed, equivalences, {
			signal: verifyAbort.signal,
		}));
	} finally {
		stopWatchdog();
	}

	writeResultArtifacts(runDir, selection.winnerReport, response);
	log(runDir, `run completed: winner w${selection.winnerIndex} (${distinct.length} distinct)`);
	await endRun(
		"completed",
		{
			ok: true,
			selection,
			failure: null,
			apply: null,
			artifacts: {
				traces: traceArtifacts,
				report: "winner-report.md",
				ranking: "ranking.json",
			},
			elapsedMs: Date.now() - runStartedAt,
			finishedAt: new Date().toISOString(),
		},
		selection.winnerIndex,
	);
} catch (error) {
	if (cancelled) {
		await endRun(
			"cancelled",
			failureResult(runStartedAt, "cancelled", `run ${manifest.runId} cancelled during verification`),
			null,
		);
	}

	const code = runFailureCode(error instanceof Error ? error : new Error(String(error)));
	let message = error instanceof Error ? error.message : String(error);

	if (isRetryableFailureCode(code)) {
		message += ` Candidate traces and captures are preserved in ${runDir}, and the attempt folders stay; retry verification without re-running candidates with retryVerifiedRunVerification(${JSON.stringify(runDir)}).`;
	}

	log(runDir, `run failed (${code}): ${message}`);
	await endRun("failed", failureResult(runStartedAt, code, message, preservedTraceArtifacts), null);
}

function runFailureCode(error: Error) {
	if (error instanceof SettleAbort) return error.code;

	if (!(error instanceof VerifierBridgeError)) return "run-failed";

	const code = verifierFailureCode(error);

	return isRetryableFailureCode(code) && manifest.candidates.length === 0 ? "probe-failed" : code;
}

async function withWinnerHandoff(state: VerifiedRunState, result: VerifiedRunResult, winnerIndex: number | null) {
	if (winnerIndex === null)
		return { state, result: { ...result, handoff: null } } satisfies {
			state: VerifiedRunState;
			result: VerifiedRunResult;
		};

	try {
		return { state, result: { ...result, handoff: await winnerHandoff(manifest, winnerIndex) } } satisfies {
			state: VerifiedRunState;
			result: VerifiedRunResult;
		};
	} catch (error) {
		const message =
			`the verifier selected w${winnerIndex}, but rendering the handoff of its branch failed: ` +
			`${error instanceof Error ? error.message : String(error)}; every attempt branch stays`;

		log(runDir, `run failed (handoff-failed): ${message}`);

		return {
			state: "failed",
			result: { ...failureResult(runStartedAt, "handoff-failed", message, result.artifacts.traces), handoff: null },
		} satisfies { state: VerifiedRunState; result: VerifiedRunResult };
	}
}

async function finishAttemptCleanup() {
	const result = manifest.result;

	if (result === null) throw new Error(`run ${manifest.runId} has no recorded outcome to finish`);

	result.attempts = await finalizeAttempts(manifest, claims);
	writeVerifiedRunManifest(runDir, manifest);
}

async function exitReleasingClaims() {
	for (const failure of await releaseAttemptClaims(claims)) log(runDir, `releasing a claim failed: ${failure}`);

	process.exit(0);
}

async function endRun(state: VerifiedRunState, result: VerifiedRunResult, winnerIndex: number | null) {
	const final = isVerifiedRunFinal({ state, result });
	const outcome = final ? await withWinnerHandoff(state, result, winnerIndex) : { state, result };

	manifest.result = outcome.result;
	manifest.state = outcome.state;
	writeVerifiedRunManifest(runDir, manifest);

	if (final) {
		try {
			await finishAttemptCleanup();
		} catch (error) {
			log(runDir, `finishing the attempts failed: ${error instanceof Error ? error.message : String(error)}`);
		}
	}

	return exitReleasingClaims();
}

function safeReadManifest() {
	try {
		return readVerifiedRunManifest(runDir);
	} catch {
		return null;
	}
}
