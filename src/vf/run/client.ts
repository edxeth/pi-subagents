import { spawn } from "node:child_process";
import { existsSync, mkdirSync, openSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { isPidAlive } from "../supervisor/manifest.ts";
import { resolveSupervisorRuntime } from "../supervisor/spawn.ts";
import { defaultVerifierCachePath } from "../verifier/bridge.ts";
import {
	isLegacyVerifiedRun,
	isTerminalRunState,
	isVerifiedRunDelivered,
	newVerifiedRunLeaseId,
	readVerifiedRunManifest,
	VERIFIED_RUN_MANIFEST_VERSION,
	verifiedRunFilePaths,
	verifiedRunResultGeneration,
	writeVerifiedRunManifest,
	type VerifiedRunManifest,
} from "./types.ts";
import { takeVerifiedRunCareLease } from "./care-lease.ts";
import {
	isFinalCleanupPending,
	isRetryableFailureCode,
	isVerifiedRunFinal,
	RETRYABLE_VERIFICATION_FAILURE_CODES,
} from "./run-finality.ts";

/**
 * Parent-side API for verified fan-out runs (ticket 07).
 *
 * `startVerifiedRun` freezes the request into a durable manifest and spawns
 * a DETACHED supervisor process that owns the run: the attempt worktrees'
 * claims, candidate spawning, settling, selection, and the winner's handoff
 * all continue under the supervisor when the parent quits, reloads, or is
 * replaced. A parent
 * re-attaches with `attachVerifiedRun` / `waitForVerifiedRunResult` and
 * acquires the delivery lease with `acquireVerifiedRunDeliveryLease` to deliver the result exactly once.
 */

function getVerifiedSupervisorEntry(): string {
	return fileURLToPath(new URL("../supervisor/verified-main.ts", import.meta.url));
}

function resolveVerifiedRunsRoot(baseDir: string): string {
	return join(baseDir, "vf-runs");
}

/** Durable run dir for a run id under a verified-runs base dir. */
export function verifiedRunDirFor(baseDir: string, runId: string): string {
	return join(resolveVerifiedRunsRoot(baseDir), runId);
}

export interface StartedVerifiedRun {
	runId: string;
	runDir: string;
	leaseId: string;
	manifestPath: string;
	/** The detached supervisor process; it leads its own process group. */
	supervisorPid: number;
}

/**
 * Write the provisioning manifest and spawn the detached supervisor that
 * owns the run. The request must already be fully resolved (attempt
 * worktrees created, candidate argv, verifier); this function spends nothing
 * on candidates.
 */
export function startVerifiedRun(options: {
	baseDir: string;
	runId: string;
	request: VerifiedRunManifest["request"];
	env?: NodeJS.ProcessEnv;
}): StartedVerifiedRun {
	const runDir = verifiedRunDirFor(options.baseDir, options.runId);
	const paths = verifiedRunFilePaths(runDir);
	mkdirSync(paths.runDir, { recursive: true });
	const leaseId = newVerifiedRunLeaseId();
	const now = new Date().toISOString();
	writeVerifiedRunManifest(runDir, {
		version: VERIFIED_RUN_MANIFEST_VERSION,
		runId: options.runId,
		createdAt: now,
		updatedAt: now,
		state: "provisioning",
		leaseId,
		lease: null,
		request: options.request,
		candidates: [],
		result: null,
		// Decision 16: no attempt has started; the supervisor adds each one before spawning it.
		launchIntents: [],
	});
	const supervisorPid = spawnVerifiedSupervisor(runDir, leaseId, options.env);

	return { runId: options.runId, runDir, leaseId, manifestPath: paths.manifest, supervisorPid };
}

/** A version-4 run whose final outcome is recorded but whose attempt cleanup has not finished (decision 16). */
function isVerifiedRunCleanupPending(manifest: VerifiedRunManifest): boolean {
	return !isLegacyVerifiedRun(manifest) && isFinalCleanupPending(manifest);
}

/** A version-4 run that halted on a retryable failure: terminal for delivery, but not final, so its folders stay. */
function isHaltedRun(manifest: VerifiedRunManifest): boolean {
	return !isLegacyVerifiedRun(manifest) && isTerminalRunState(manifest.state) && !isVerifiedRunFinal(manifest);
}

/** Spawn the detached supervisor and return its PID. */
function spawnVerifiedSupervisor(runDir: string, leaseId: string, env?: NodeJS.ProcessEnv): number {
	const runtime = resolveSupervisorRuntime();
	const paths = verifiedRunFilePaths(runDir);
	const logFd = openSync(paths.supervisorLog, "a");

	// The override's arguments (PI_SUBAGENT_SUPERVISOR_RUNTIME="node --experimental-strip-types") go before the entry.
	const child = spawn(runtime.command, [...runtime.preArgs, getVerifiedSupervisorEntry(), runDir, leaseId], {
		detached: true, // survives parent quit; gets its own process group
		stdio: ["ignore", logFd, logFd],
		env: env ?? process.env,
	});

	child.unref();

	if (child.pid === undefined)
		throw new Error(`the verified-run supervisor for ${runDir} could not be started (${runtime.command})`);

	return child.pid;
}

/** This version refuses to drive a run written before version 4; the message says what to clean by hand. */
export class LegacyVerifiedRunError extends Error {
	constructor(message: string) {
		super(message);
		this.name = "LegacyVerifiedRunError";
	}
}

/**
 * Refuse to drive a run written before version 4 (plan decision 16): such a
 * run staged its winner into the parent checkout, and a replacement
 * supervisor or a retry would run this build's supervisor code on it. The
 * error names what is left to clean by hand.
 */
function assertNotLegacyRun(manifest: VerifiedRunManifest, action: string): void {
	if (!isLegacyVerifiedRun(manifest)) return;

	const folders = manifest.request.candidates.map((candidate) => candidate.worktree);
	const branches = manifest.request.candidates.map((candidate) => candidate.internalBranch);

	throw new LegacyVerifiedRunError(
		`Cannot ${action}: run ${manifest.runId} has run-record version ${manifest.version}; it was created by an earlier pi-subagents version that staged the winner into the parent checkout, and this version never drives such a run. ` +
			`Clean up by hand in ${manifest.request.sourceRepo}: remove the attempt worktree folders ${folders.join(", ")} (\`git worktree remove <folder>\`), and delete the branches ${branches.join(", ")} once nothing on them is needed.`,
	);
}

/** Replace a supervisor whose lease is dead; the new one adopts live candidates. */
export function respawnVerifiedSupervisor(runDir: string, options: { env?: NodeJS.ProcessEnv } = {}): void {
	const manifest = readVerifiedRunManifest(runDir);

	// A final run whose cleanup was interrupted gets a supervisor that only finishes the cleanup.
	if (isTerminalRunState(manifest.state) && !isVerifiedRunCleanupPending(manifest)) {
		throw new Error(`Cannot respawn supervisor: run ${manifest.runId} is already ${manifest.state}.`);
	}

	if (manifest.lease && isPidAlive(manifest.lease.pid)) {
		throw new Error(`Cannot respawn supervisor for run ${manifest.runId}: pid ${manifest.lease.pid} is still alive.`);
	}

	assertNotLegacyRun(manifest, "replace the supervisor");

	const care = takeVerifiedRunCareLease(runDir);

	if (!care.taken) {
		throw new Error(
			`Cannot respawn supervisor for run ${manifest.runId}: pid ${care.holderPid} holds the care lease ` +
				"(a concurrent session is already replacing this supervisor).",
		);
	}

	spawnVerifiedSupervisor(runDir, manifest.leaseId, options.env);
}

/**
 * Retry verification for a halted run (ticket 06): re-rank the preserved
 * candidate traces and captures without re-running any candidate. Allowed
 * only for selection-phase failures of a version 4 run whose candidates all
 * settled and whose sessions and kept attempt folders are intact. An optional verifier override lets the parent
 * point the retry at a repaired backend (fixed credentials, another model,
 * another criteria file) under the same non-empty model/criteria rules as
 * the original launch.
 */
export function retryVerifiedRunVerification(
	runDir: string,
	options: { verifier?: Partial<VerifiedRunManifest["request"]["verifier"]>; env?: NodeJS.ProcessEnv } = {},
): StartedVerifiedRun {
	const manifest = readVerifiedRunManifest(runDir);

	assertVerificationRetryAllowed(manifest);
	assertNotLegacyRun(manifest, "retry verification");
	assertRetryableFailure(manifest);
	assertRetryArtifactsPresent(manifest);
	applyRetryVerifierOverride(manifest, options.verifier);

	// The halted attempt's cache carries the degenerate scores that stopped
	// the run; a retry must re-ask the backend, not replay the poison.
	rmSync(defaultVerifierCachePath(runDir), { force: true });
	const leaseId = newVerifiedRunLeaseId();
	manifest.resultGeneration = verifiedRunResultGeneration(manifest) + 1;
	manifest.state = "verifying";
	manifest.result = null;
	manifest.leaseId = leaseId;
	manifest.lease = null;
	writeVerifiedRunManifest(runDir, manifest);
	resetDeliveryArtifacts(runDir);
	const paths = verifiedRunFilePaths(runDir);
	const supervisorPid = spawnVerifiedSupervisor(runDir, leaseId, options.env);

	return { runId: manifest.runId, runDir, leaseId, manifestPath: paths.manifest, supervisorPid };
}

/**
 * Each outcome of a run is deliverable exactly once: after its result
 * generation rotates (a verification retry, a cancelled halted run), the
 * previous generation's delivery claim, lease, and receipt are removed, so
 * the new outcome is delivered once more.
 */
function resetDeliveryArtifacts(runDir: string): void {
	const paths = verifiedRunFilePaths(runDir);

	rmSync(paths.deliveryClaim, { force: true });
	rmSync(paths.deliveryLease, { force: true });
	rmSync(paths.deliveryReceipt, { force: true });
}

/** A retry re-ranks an already-settled selection-phase failure; anything else still running or already won stays put. */
function assertVerificationRetryAllowed(manifest: VerifiedRunManifest): void {
	if (!isTerminalRunState(manifest.state)) {
		throw new Error(`Cannot retry verification: run ${manifest.runId} is still ${manifest.state}.`);
	}

	if (manifest.result?.ok) {
		throw new Error(`Cannot retry verification: run ${manifest.runId} already completed with a winner.`);
	}
}

function assertRetryableFailure(manifest: VerifiedRunManifest): void {
	const failure = manifest.result?.failure;

	if (!failure || !isRetryableFailureCode(failure.code)) {
		throw new Error(
			`Cannot retry verification: run ${manifest.runId} failed with ${failure?.code ?? "(no failure recorded)"}, ` +
				`which is not a selection-phase failure (${RETRYABLE_VERIFICATION_FAILURE_CODES.join(", ")}). Start a fresh launch instead.`,
		);
	}

	const settled = manifest.candidates.filter((candidate) => candidate.settled).length;

	if (settled !== manifest.request.candidateCount) {
		throw new Error(
			`Cannot retry verification: only ${settled}/${manifest.request.candidateCount} candidates settled; the retry re-ranks traces, it never re-runs candidates.`,
		);
	}
}

/** The retry re-ranks preserved traces; it never re-runs candidates, so their artifacts must still exist. */
function assertRetryArtifactsPresent(manifest: VerifiedRunManifest): void {
	for (const spec of manifest.request.candidates) {
		if (!existsSync(spec.sessionFile)) {
			throw new Error(`Cannot retry verification: candidate session ${spec.sessionFile} is gone.`);
		}

		if (!existsSync(spec.worktree)) {
			throw new Error(`Cannot retry verification: candidate worktree ${spec.worktree} is gone.`);
		}
	}
}

/** The override replaces verifier fields under the same non-empty model/criteria rules as the original launch. */
function applyRetryVerifierOverride(
	manifest: VerifiedRunManifest,
	override?: Partial<VerifiedRunManifest["request"]["verifier"]>,
): void {
	if (!override) return;

	const merged = { ...manifest.request.verifier, ...override };

	if (!merged.model?.trim() || !merged.criteriaPath?.trim()) {
		throw new Error("Cannot retry verification: the verifier override must keep a non-empty model and criteriaPath.");
	}

	manifest.request.verifier = merged;
}

export interface VerifiedRunSnapshot {
	manifest: VerifiedRunManifest;
	supervisorAlive: boolean;
	delivered: boolean;
}

export function attachVerifiedRun(runDir: string): VerifiedRunSnapshot {
	const manifest = readVerifiedRunManifest(runDir);

	return {
		manifest,
		supervisorAlive: isPidAlive(manifest.lease?.pid),
		delivered: isVerifiedRunDelivered(runDir),
	};
}

/** True when a run has no live supervisor but is not terminal, or is final with its cleanup unfinished (needs respawn). */
export function isVerifiedRunOrphaned(snapshot: VerifiedRunSnapshot): boolean {
	if (isTerminalRunState(snapshot.manifest.state) && !isVerifiedRunCleanupPending(snapshot.manifest)) return false;

	return !snapshot.manifest.lease || !isPidAlive(snapshot.manifest.lease.pid);
}

export function waitForVerifiedRunResult(
	runDir: string,
	options: { timeoutMs?: number; pollMs?: number; signal?: AbortSignal } = {},
): Promise<VerifiedRunManifest> {
	const pollMs = options.pollMs ?? 250;
	const deadline = options.timeoutMs ? Date.now() + options.timeoutMs : Number.POSITIVE_INFINITY;

	return new Promise((resolve, reject) => {
		let timer: NodeJS.Timeout | undefined;

		const clear = () => {
			if (timer) clearTimeout(timer);
		};

		const poll = () => {
			if (options.signal?.aborted) {
				clear();
				reject(new Error(`verified-run wait aborted: ${options.signal?.reason ?? "aborted"}`));

				return;
			}

			let manifest: VerifiedRunManifest;

			try {
				manifest = readVerifiedRunManifest(runDir);
			} catch (error) {
				clear();
				reject(error);

				return;
			}

			// A final run's live supervisor is still removing attempt folders: its record is complete only after that.
			const cleaning = isVerifiedRunCleanupPending(manifest) && isPidAlive(manifest.lease?.pid);

			if (isTerminalRunState(manifest.state) && !cleaning) {
				clear();
				resolve(manifest);

				return;
			}

			if (Date.now() > deadline) {
				clear();
				reject(new Error(`Timed out waiting for verified run ${manifest.runId} (state ${manifest.state}).`));

				return;
			}

			timer = setTimeout(poll, pollMs);
		};

		timer = setTimeout(poll, 0);
		options.signal?.addEventListener(
			"abort",
			() => {
				clear();
				reject(new Error(`verified-run wait aborted: ${options.signal?.reason ?? "aborted"}`));
			},
			{ once: true },
		);
	});
}

export function requestVerifiedRunCancel(runDir: string): void {
	const paths = verifiedRunFilePaths(runDir);
	writeFileSync(paths.cancelSentinel, `${new Date().toISOString()}\n`);
	const manifest = readVerifiedRunManifest(runDir);

	if (manifest.lease && isPidAlive(manifest.lease.pid)) {
		try {
			process.kill(manifest.lease.pid, "SIGTERM");
		} catch {
			// The sentinel covers it; the supervisor polls every tick.
		}
	}
}

/**
 * Cancel a run that halted on a retryable failure (decision 16): its record
 * becomes final (`cancelled`) before anything is removed, and a supervisor
 * that only finishes the attempt cleanup is started; no candidate and no
 * verifier runs again. Its delivery generation rotates, like a retry.
 */
function cancelHaltedRun(runDir: string, manifest: VerifiedRunManifest): void {
	const halted = manifest.result?.failure;
	const leaseId = newVerifiedRunLeaseId();

	manifest.state = "cancelled";
	manifest.result = {
		ok: false,
		selection: null,
		apply: null,
		failure: {
			code: "cancelled",
			message: `run ${manifest.runId} was cancelled after its verification halted (${halted?.code ?? "unknown"}: ${halted?.message ?? "no message"})`,
		},
		artifacts: manifest.result?.artifacts ?? { traces: [], report: "winner-report.md", ranking: "ranking.json" },
		elapsedMs: manifest.result?.elapsedMs ?? 0,
		finishedAt: new Date().toISOString(),
	};
	manifest.resultGeneration = verifiedRunResultGeneration(manifest) + 1;
	manifest.leaseId = leaseId;
	manifest.lease = null;
	writeVerifiedRunManifest(runDir, manifest);
	resetDeliveryArtifacts(runDir);
	spawnVerifiedSupervisor(runDir, leaseId);
}

/** Wait until a final run's cleanup is recorded, or its cleanup supervisor exited without finishing it. */
async function waitForAttemptCleanup(runDir: string, pollMs: number, deadline: number): Promise<VerifiedRunManifest> {
	for (;;) {
		const manifest = readVerifiedRunManifest(runDir);
		const gaveUp = manifest.lease !== null && !isPidAlive(manifest.lease.pid);

		if (!isVerifiedRunCleanupPending(manifest) || gaveUp) return manifest;

		if (Date.now() > deadline) throw new Error(`Timed out waiting for the attempt cleanup of run ${manifest.runId}.`);

		// oxlint-disable-next-line no-await-in-loop -- poll: each read must follow the previous sleep.
		await new Promise((resolve) => setTimeout(resolve, pollMs));
	}
}

export async function cancelVerifiedRun(
	runDir: string,
	options: { timeoutMs?: number; pollMs?: number } = {},
): Promise<{ outcome: "cancelled" | "already-terminal"; manifest: VerifiedRunManifest }> {
	const pollMs = options.pollMs ?? 250;
	const deadline = Date.now() + (options.timeoutMs ?? Number.POSITIVE_INFINITY);
	let manifest = readVerifiedRunManifest(runDir);

	// A halted run's supervisor may still be releasing its claims; the cancellation starts once it is gone.
	while (isHaltedRun(manifest) && isPidAlive(manifest.lease?.pid) && Date.now() < deadline) {
		// oxlint-disable-next-line no-await-in-loop -- poll: each read must follow the previous sleep.
		await new Promise((resolve) => setTimeout(resolve, pollMs));
		manifest = readVerifiedRunManifest(runDir);
	}

	if (isHaltedRun(manifest)) {
		if (isPidAlive(manifest.lease?.pid)) {
			throw new Error(`Cannot cancel run ${manifest.runId}: its supervisor (pid ${manifest.lease?.pid}) did not exit.`);
		}

		cancelHaltedRun(runDir, manifest);

		return { outcome: "cancelled", manifest: await waitForAttemptCleanup(runDir, pollMs, deadline) };
	} else if (isTerminalRunState(manifest.state)) {
		return { outcome: "already-terminal", manifest };
	} else {
		requestVerifiedRunCancel(runDir);
	}

	const final = await waitForVerifiedRunResult(runDir, options);

	return { outcome: "cancelled", manifest: final };
}

/** Discover run dirs under a runs root (reattach scan); missing dir yields []. */
export function listVerifiedRuns(baseDir: string): string[] {
	const root = resolveVerifiedRunsRoot(baseDir);

	if (!existsSync(root)) return [];

	return readdirSync(root, { withFileTypes: true })
		.filter((entry) => entry.isDirectory())
		.map((entry) => join(root, entry.name));
}
