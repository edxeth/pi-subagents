import { spawn, type ChildProcess } from "node:child_process";
import { existsSync, rmSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import type { Claim } from "../../worktree/claim.ts";
import { isPidAlive } from "../../process/pid-liveness.ts";
import { createProcessGroupInspector } from "../../process/process-group-liveness.ts";
import { STOP_ESCALATION_MS } from "../../process/process-group-stop.ts";
import { ownAttemptClaims, releaseAttemptClaims } from "../run/attempt-claims.ts";
import {
	attemptRuntime,
	captureStoppedAttempts,
	finalizeAttempts,
	settleUnknownLaunches,
	winnerHandoff,
} from "./attempt-worktrees.ts";
import { runVerifierProbe } from "../verifier/bridge.ts";
import { probeFailureCode, selectionFailureCode, VerifierBridgeError } from "../verifier/bridge-contract.ts";
import { isRetryableFailureCode, isVerifiedRunFinal, verifiedRunPhase } from "../run/run-finality.ts";
import {
	collapseDuplicates,
	completedResult,
	failureResult,
	finishedCandidates,
	selectWinner,
	writeResultArtifacts,
	writeTraceArtifacts,
	SettleAbort,
} from "./verified-settle.ts";
import {
	isLegacyVerifiedRun,
	isTerminalRunState,
	readVerifiedRunManifest,
	requireLaunchSnapshot,
	verifiedRunFilePaths,
	writeVerifiedRunManifest,
	type VerifiedRunManifest,
	type VerifiedRunResult,
	type VerifiedRunState,
} from "../run/types.ts";

const TICK_MS = 250;

const HEARTBEAT_MS = 5000;

const CLAIM_TIMEOUT_MS = 60_000;

const STOP_PROOF_TIMEOUT_MS = 10_000;

function fail(message: string, code = 2): never {
	process.stderr.write(`[verified-supervisor] ${message}\n`);
	process.exit(code);
}

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

const [runDir, leaseId] = process.argv.slice(2);

if (!runDir || !leaseId) {
	fail(`usage: ${basename(process.argv[1] ?? "verified-main.ts")} <runDir> <leaseId>`);
}

const { supervisorLog, careLease, cancelSentinel } = verifiedRunFilePaths(runDir);

function log(message: string) {
	writeFileSync(supervisorLog, `[verified-supervisor ${new Date().toISOString()}] ${message}\n`, { flag: "a" });
}

let manifest: VerifiedRunManifest;

try {
	manifest = readVerifiedRunManifest(runDir);
} catch (error) {
	fail(`cannot read manifest: ${error instanceof Error ? error.message : String(error)}`);
}

const cleanupOnly = verifiedRunPhase(manifest) === "cleaning";

if (isTerminalRunState(manifest.state) && !cleanupOnly) {
	log(`run ${manifest.runId} already ${manifest.state}; nothing to own`);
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

log(`claimed run ${manifest.runId} (pid ${process.pid})`);

rmSync(careLease, { force: true });

const children = new Map<number, ChildProcess>();

const exits = new Map<number, { code: number | null; signal: string | null }>();

const claims = new Map<number, Claim>();

const { groupExists } = createProcessGroupInspector();

function isCandidateGroupAlive(pgid: number) {
	return pgid > 0 && groupExists(pgid);
}

function killGroup(pgid: number, signal: NodeJS.Signals) {
	try {
		process.kill(-pgid, signal);
	} catch {}
}

async function killAllCandidates() {
	const graceDeadline = Date.now() + STOP_ESCALATION_MS;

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

	for (const spec of request.candidates) {
		if (attemptRuntime(manifest, spec.index)) continue;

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
			log(`candidate w${spec.index} spawn error: ${error.message}`);
			const record = attemptRuntime(manifest, spec.index);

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
		log(`spawned candidate w${spec.index} pid ${pid} in ${spec.worktree}`);
	}
}

async function gateVerifierCapability() {
	if (manifest.candidates.length > 0) return;

	try {
		const { model, coverage, canary } = await runVerifierProbe(manifest.request.verifier, {
			cwd: runDir,
			signal: verifyAbort.signal,
		});

		log(
			`capability probe passed: model=${model} ${coverage.scoreA.length} A-T letters at <score_A>, canary ${canary.goodScore.toFixed(3)} > ${canary.badScore.toFixed(3)}`,
		);
	} catch (error) {
		if (error instanceof VerifierBridgeError) throw new SettleAbort(probeFailureCode(error.kind), error.message);

		throw error;
	}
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

function cancel() {
	cancelled = true;
	verifyAbort.abort();
}

process.on("SIGTERM", cancel);

process.on("SIGINT", cancel);

function cancelRequested() {
	if (!cancelled && existsSync(cancelSentinel)) {
		log("cancel observed");
		cancel();
	}

	return cancelled;
}

function holdsLease(current: VerifiedRunManifest) {
	return current.leaseId === manifest.leaseId && (!current.lease || current.lease.pid === process.pid);
}

function writeDueHeartbeat() {
	if (Date.now() - lastHeartbeat < HEARTBEAT_MS) return;
	lastHeartbeat = Date.now();

	if (manifest.lease) manifest.lease.heartbeatAt = new Date().toISOString();
	writeVerifiedRunManifest(runDir, manifest);
}

function startWatchdog() {
	const interval = setInterval(() => {
		cancelRequested();
		const current = safeReadManifest();

		if (current && !holdsLease(current)) {
			log("lease lost; aborting verification");
			verifyAbort.abort();
		}

		writeDueHeartbeat();
	}, TICK_MS);

	return () => clearInterval(interval);
}

if (cleanupOnly) {
	log(`run ${manifest.runId} is ${manifest.state}; finishing the attempt cleanup a predecessor began`);

	try {
		await ownAttemptClaims(manifest, claims, CLAIM_TIMEOUT_MS);
		await finishAttemptCleanup();
	} catch (error) {
		log(`finishing the attempt cleanup failed: ${error instanceof Error ? error.message : String(error)}`);
	}

	await exitReleasingClaims();
}

try {
	const stopWatchdog = startWatchdog();
	await ownAttemptClaims(manifest, claims, CLAIM_TIMEOUT_MS);

	if (settleUnknownLaunches(manifest) > 0) {
		log(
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

		if (cancelRequested()) {
			log("killing candidates");
			// oxlint-disable-next-line no-await-in-loop -- sequential supervisor tick; the process exits after this.
			await killAllCandidates();

			for (const candidate of manifest.candidates) {
				if (!candidate.settled) {
					candidate.settled = true;
					candidate.exitSignal = "SIGTERM";
				}
			}

			log("run cancelled");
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

		if (!holdsLease(current)) {
			// oxlint-disable-next-line no-await-in-loop -- sequential supervisor tick; the process exits after this.
			await killAllCandidates();
			fail("lease lost: another supervisor took over this run", 5);
		}

		persistCandidateExits();
	}

	await captureStoppedAttempts(manifest, STOP_PROOF_TIMEOUT_MS);
	manifest.state = "verifying";
	writeVerifiedRunManifest(runDir, manifest);

	const finished = finishedCandidates(manifest);
	const candidates = collapseDuplicates(finished);
	const { distinct, equivalences } = candidates;
	preservedTraceArtifacts = writeTraceArtifacts(runDir, finished);
	log(
		`settled: ${distinct.length} distinct completed (${equivalences.length} collapsed) of ${manifest.request.candidates.length}`,
	);

	if (equivalences.length > 0) {
		log(
			`equivalent candidates (identical tree + report): ${equivalences.map((e) => `w${e.candidate}=w${e.equivalentTo}`).join(", ")}`,
		);
	}

	const { selection, response } = await selectWinner(manifest, runDir, candidates, verifyAbort.signal).finally(
		stopWatchdog,
	);

	writeResultArtifacts(runDir, selection.winnerReport, response);
	log(`run completed: winner w${selection.winnerIndex} (${distinct.length} distinct)`);
	await endRun("completed", completedResult(runStartedAt, selection, preservedTraceArtifacts), selection.winnerIndex);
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

	log(`run failed (${code}): ${message}`);
	await endRun("failed", failureResult(runStartedAt, code, message, preservedTraceArtifacts), null);
}

function runFailureCode(error: Error) {
	if (error instanceof SettleAbort) return error.code;

	return error instanceof VerifierBridgeError ? selectionFailureCode(error.kind) : "run-failed";
}

interface RunOutcome {
	state: VerifiedRunState;
	result: VerifiedRunResult;
}

async function withWinnerHandoff(state: VerifiedRunState, result: VerifiedRunResult, winnerIndex: number | null) {
	if (winnerIndex === null) return { state, result: { ...result, handoff: null } } satisfies RunOutcome;

	try {
		return {
			state,
			result: { ...result, handoff: await winnerHandoff(manifest, winnerIndex) },
		} satisfies RunOutcome;
	} catch (error) {
		const message =
			`the verifier selected w${winnerIndex}, but rendering the handoff of its branch failed: ` +
			`${error instanceof Error ? error.message : String(error)}; every attempt branch stays`;

		log(`run failed (handoff-failed): ${message}`);

		return {
			state: "failed",
			result: { ...failureResult(runStartedAt, "handoff-failed", message, result.artifacts.traces), handoff: null },
		} satisfies RunOutcome;
	}
}

async function finishAttemptCleanup() {
	const result = manifest.result;

	if (result === null) throw new Error(`run ${manifest.runId} has no recorded outcome to finish`);

	result.attempts = await finalizeAttempts(manifest, claims);
	writeVerifiedRunManifest(runDir, manifest);
}

async function exitReleasingClaims() {
	for (const failure of await releaseAttemptClaims(claims)) log(`releasing a claim failed: ${failure}`);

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
			log(`finishing the attempts failed: ${error instanceof Error ? error.message : String(error)}`);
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
