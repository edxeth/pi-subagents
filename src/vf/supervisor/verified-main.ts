import { spawn, type ChildProcess } from "node:child_process";
import { existsSync, rmSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import type { Claim } from "../../worktree/record.ts";
import { isPidAlive } from "./manifest.ts";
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

/**
 * Detached supervisor entrypoint for a verified fan-out run (ticket 07).
 * Usage: `<runtime> verified-main.ts <runDir> <leaseId>`.
 *
 * The supervisor owns the run end-to-end: it owns the claims of the attempt
 * worktrees the launching parent created from one launch snapshot, spawns the
 * candidates as detached processes (one process group each), captures each
 * one on its attempt branch once it is proven stopped, then flattens + ranks
 * the completed ones and writes the terminal result. Only a final run removes
 * attempt folders and hands back the winner's branch (plan decision 16).
 * Candidates survive supervisor replacement; a takeover supervisor adopts the
 * still-running process groups instead of re-spawning them.
 *
 * Exit codes: 0 = terminal state reached, 2 = usage/manifest/protocol
 * error, 5 = lease lost.
 */

const TICK_MS = 250;

const HEARTBEAT_MS = 5000;

const KILL_GRACE_MS = 5000;

/** How long a live holder (the parent before its hand-over, a predecessor that lost its lease) may keep an attempt claim. */
const CLAIM_TIMEOUT_MS = 60_000;

/** How long a settled attempt may take to be proven stopped before it is left uncaptured. */
const STOP_PROOF_TIMEOUT_MS = 10_000;

function log(runDir: string, message: string): void {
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

// Decision 16: a final run whose cleanup a predecessor did not finish is owned again, for the cleanup only.
const cleanupOnly = !isLegacyVerifiedRun(manifest) && isFinalCleanupPending(manifest);

if (isTerminalRunState(manifest.state) && !cleanupOnly) {
	log(runDir, `run ${manifest.runId} already ${manifest.state}; nothing to own`);
	process.exit(0);
}

if (isLegacyVerifiedRun(manifest)) {
	// Decision 16: a version 2 or 3 run staged its winner; only its own (older) supervisor may drive it.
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

// This run is owned now: release the care lease that serialized the respawn.
rmSync(verifiedRunFilePaths(runDir).careLease, { force: true });

/** Live child handles for candidates this process spawned (adoption uses group liveness only). */
const children = new Map<number, ChildProcess>();

/** Exit bookkeeping updated from 'exit' events; persisted by the tick loop. */
const exits = new Map<number, { code: number | null; signal: string | null }>();

/** The attempt claims this process owns, until the run ends or this supervisor exits. */
const claims = new Map<number, Claim>();

function killGroup(pgid: number, signal: NodeJS.Signals): void {
	try {
		process.kill(-pgid, signal);
	} catch {
		// Already gone.
	}
}

async function killAllCandidates(): Promise<void> {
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

function spawnCandidates(): void {
	const request = manifest.request;
	const specs = request.candidates;
	const recorded = new Set(manifest.candidates.map((candidate) => candidate.index));

	for (const spec of specs) {
		if (recorded.has(spec.index)) continue; // adopted by a predecessor; never re-spawn

		if (!existsSync(spec.worktree)) {
			fail(`candidate worktree missing before spawn: ${spec.worktree}`);
		}

		// Decision 16: the launch intent is durable before the process can exist, so a crash from here
		// until the PID is recorded leaves an attempt that a replacement keeps instead of removing.
		manifest.launchIntents = [...(manifest.launchIntents ?? []), spec.index];
		writeVerifiedRunManifest(runDir, manifest);

		const child = spawn(request.piCommand, [...request.piCommandArgs, ...spec.args], {
			cwd: join(spec.worktree, requireLaunchSnapshot(manifest).relativeCwd),
			detached: true, // own process group: survives this supervisor's death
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
		// Persist each pid the moment it exists: a supervisor crash mid-spawn
		// must leave every spawned candidate adoptable (never orphaned and
		// never re-spawned) by the takeover supervisor.
		writeVerifiedRunManifest(runDir, manifest);
		log(runDir, `spawned candidate w${spec.index} pid ${pid} in ${spec.worktree}`);
	}
}

/** The probe request a capability gate sends: the run's verifier settings verbatim. */
function buildCapabilityProbePayload(verifier: VerifiedRunManifest["request"]["verifier"]) {
	return {
		model: verifier.model,
		thinking: verifier.thinking,
		criteriaPath: verifier.criteriaPath,
		env: verifier.env,
		mockVerifier: verifier.mockVerifier ?? null,
	};
}

/**
 * Ticket 06 capability gate: before any candidate is launched, the
 * configured verifier backend must pass the preflight probe
 * (usable A-T score-token logprobs) and the deterministic good-vs-bad
 * canary. A logprob-less backend fails here, having spent nothing.
 */
async function gateVerifierCapability(): Promise<{
	coverage: string[];
	canary: { goodScore: number; badScore: number };
} | null> {
	if (manifest.candidates.length > 0) return null; // adopted run: a predecessor already gated

	const probe = await runVerifierProbe(buildCapabilityProbePayload(manifest.request.verifier), {
		cwd: runDir,
		signal: verifyAbort.signal,
	});

	log(
		runDir,
		`capability probe passed: model=${probe.model} ${probe.coverage.scoreA.length} A-T letters at <score_A>, canary ${probe.canary.goodScore.toFixed(3)} > ${probe.canary.badScore.toFixed(3)}`,
	);

	return { coverage: probe.coverage.scoreA, canary: probe.canary };
}

function persistCandidateExits(): void {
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
			// Adopted candidate (spawned by a dead predecessor): the exit code is
			// unobservable; settle detection falls back to the session file.
			candidate.settled = true;
			candidate.exitCode = null;
			dirty = true;
		}
	}

	if (dirty) writeVerifiedRunManifest(runDir, manifest);
}

function allSettled(): boolean {
	return manifest.candidates.length > 0 && manifest.candidates.every((candidate) => candidate.settled);
}

let cancelled = false;

const verifyAbort = new AbortController();

let lastHeartbeat = Date.now();

/** Traces written before a failure stay in the result's artifact list (ticket 06). */
let preservedTraceArtifacts: string[] = [];

process.on("SIGTERM", () => {
	cancelled = true;
	verifyAbort.abort();
});

process.on("SIGINT", () => {
	cancelled = true;
	verifyAbort.abort();
});

/** Watchdog covering every verifier call (gate + selection): cancellation,
 * lease loss, and heartbeat must be honored while the bridge runs. */
function startWatchdog(): () => void {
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

function verifierFailureCode(error: VerifierBridgeError): string {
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
	// Decision 16: own every attempt's claim before anything else, so no sweep can act on an attempt of this run.
	await ownAttemptClaims(manifest, claims, CLAIM_TIMEOUT_MS);

	if (settleUnknownLaunches(manifest) > 0) {
		log(
			runDir,
			"attempts that may have started without a recorded process are settled without a capture and not spawned again",
		);
		writeVerifiedRunManifest(runDir, manifest);
	}

	// Ticket 06: gate the verifier backend BEFORE launching candidates (a
	// fresh run only — an adopted run already paid for its candidates behind
	// a gate a predecessor passed). Decision 16: the attempt worktrees already
	// exist (the parent made them from the launch snapshot), so a failed gate
	// ends a final run: `endRun` captures the untouched attempts and removes
	// their folders, and their branches stay (`runFailureCode` keeps such a
	// failure from being retryable).
	await gateVerifierCapability();
	spawnCandidates(); // spawns only candidates no predecessor already recorded
	manifest.state = "running";
	writeVerifiedRunManifest(runDir, manifest);

	while (!allSettled()) {
		// The tick loop is inherently sequential: every awaited step below
		// (sleep, kill, settle) must finish before the next tick reads state.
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

		if (!current) continue; // atomic-rename race; retry next tick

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

	// Decision 16: every stopped attempt is captured on its branch, failed ones too; the folders stay.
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
		// Ticket 06: a halted selection preserves everything the candidates
		// paid for; the retry path re-ranks frozen traces without respawning.
		message += ` Candidate traces and captures are preserved in ${runDir}, and the attempt folders stay; retry verification without re-running candidates with retryVerifiedRunVerification(${JSON.stringify(runDir)}).`;
	}

	log(runDir, `run failed (${code}): ${message}`);
	await endRun("failed", failureResult(runStartedAt, code, message, preservedTraceArtifacts), null);
}

/**
 * The failure code of a run that stopped on `error`. A verifier failure
 * before any candidate launched (the capability gate) can never be retried,
 * because a retry re-ranks settled candidates; it gets a code that is not
 * retryable, so the run is final and its attempt folders do not wait forever.
 */
function runFailureCode(error: Error): string {
	if (error instanceof SettleAbort) return error.code;

	if (!(error instanceof VerifierBridgeError)) return "run-failed";

	const code = verifierFailureCode(error);

	return isRetryableFailureCode(code) && manifest.candidates.length === 0 ? "probe-failed" : code;
}

/**
 * The winner's handoff, rendered before any folder is removed. A run whose
 * selection succeeded but whose handoff cannot be rendered is not reported
 * as a success: it fails with `handoff-failed`, which is final, and every
 * attempt branch stays.
 */
async function withWinnerHandoff(
	state: VerifiedRunState,
	result: VerifiedRunResult,
	winnerIndex: number | null,
): Promise<{ state: VerifiedRunState; result: VerifiedRunResult }> {
	if (winnerIndex === null) return { state, result: { ...result, handoff: null } };

	try {
		return { state, result: { ...result, handoff: await winnerHandoff(manifest, winnerIndex) } };
	} catch (error) {
		const message =
			`the verifier selected w${winnerIndex}, but rendering the handoff of its branch failed: ` +
			`${error instanceof Error ? error.message : String(error)}; every attempt branch stays`;

		log(runDir, `run failed (handoff-failed): ${message}`);

		return {
			state: "failed",
			result: { ...failureResult(runStartedAt, "handoff-failed", message, result.artifacts.traces), handoff: null },
		};
	}
}

/** Capture and remove every attempt of the recorded final run, then record what each capture did. */
async function finishAttemptCleanup(): Promise<void> {
	const result = manifest.result;

	if (result === null) throw new Error(`run ${manifest.runId} has no recorded outcome to finish`);

	result.attempts = await finalizeAttempts(manifest, claims);
	writeVerifiedRunManifest(runDir, manifest);
}

async function exitReleasingClaims(): Promise<never> {
	for (const failure of await releaseAttemptClaims(claims)) log(runDir, `releasing a claim failed: ${failure}`);

	process.exit(0);
}

/**
 * Write the terminal record and exit. For a final run (decision 16: a winner,
 * a cancellation, or a failure without a retry), the record that ends the run,
 * with the winner's handoff, is durable before any attempt folder is removed;
 * the cleanup then captures every attempt with removal and records it. A
 * replacement supervisor finishes an interrupted cleanup (`cleanupOnly`) and
 * never selects again. A retryable failure keeps every folder. The claims are
 * released last: the run is over for this process, and the sweep handles what
 * stays.
 */
async function endRun(state: VerifiedRunState, result: VerifiedRunResult, winnerIndex: number | null): Promise<never> {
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

function safeReadManifest(): VerifiedRunManifest | null {
	try {
		return readVerifiedRunManifest(runDir);
	} catch {
		return null;
	}
}
