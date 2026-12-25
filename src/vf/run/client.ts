import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, openSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { getProjectCacheDir } from "../../cache-paths.ts";
import { isPidAlive } from "../../process/pid-liveness.ts";
import { resolveSupervisorRuntime } from "../supervisor/spawn.ts";
import { defaultVerifierCachePath } from "../verifier/bridge.ts";
import { RETRYABLE_VERIFICATION_FAILURE_CODES } from "../verifier/bridge-contract.ts";
import {
	isLegacyVerifiedRun,
	isTerminalRunState,
	readVerifiedRunManifest,
	VERIFIED_RUN_MANIFEST_VERSION,
	verifiedRunFilePaths,
	verifiedRunResultGeneration,
	writeVerifiedRunManifest,
	type VerifiedRunManifest,
} from "./types.ts";
import { takeVerifiedRunCareLease } from "./run-leases.ts";
import { isRetryableFailureCode, verifiedRunPhase } from "./run-finality.ts";

const RUN_POLL_MS = 250;

function getVerifiedSupervisorEntry() {
	return fileURLToPath(new URL("../supervisor/verified-main.ts", import.meta.url));
}

export function verifiedRunsBaseDir(cwd: string) {
	return getProjectCacheDir(cwd);
}

function resolveVerifiedRunsRoot(baseDir: string) {
	return join(baseDir, "verified-runs");
}

export function verifiedRunDirFor(baseDir: string, runId: string) {
	return join(resolveVerifiedRunsRoot(baseDir), runId);
}

function newLeaseId() {
	return randomUUID().replace(/-/g, "").slice(0, 16);
}

export function startVerifiedRun(options: { baseDir: string; runId: string; request: VerifiedRunManifest["request"] }) {
	const runDir = verifiedRunDirFor(options.baseDir, options.runId);
	mkdirSync(runDir, { recursive: true });
	const leaseId = newLeaseId();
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
		launchIntents: [],
	});

	return { runDir, supervisorPid: spawnVerifiedSupervisor(runDir, leaseId) };
}

function startNextGeneration(runDir: string, manifest: VerifiedRunManifest) {
	const { deliveryClaim, deliveryLease, deliveryReceipt } = verifiedRunFilePaths(runDir);

	manifest.resultGeneration = verifiedRunResultGeneration(manifest) + 1;
	manifest.leaseId = newLeaseId();
	manifest.lease = null;
	writeVerifiedRunManifest(runDir, manifest);

	for (const path of [deliveryClaim, deliveryLease, deliveryReceipt]) rmSync(path, { force: true });
	spawnVerifiedSupervisor(runDir, manifest.leaseId);
}

function spawnVerifiedSupervisor(runDir: string, leaseId: string) {
	const runtime = resolveSupervisorRuntime();
	const logFd = openSync(verifiedRunFilePaths(runDir).supervisorLog, "a");

	const child = spawn(runtime.command, [...runtime.preArgs, getVerifiedSupervisorEntry(), runDir, leaseId], {
		detached: true,
		stdio: ["ignore", logFd, logFd],
	});

	child.unref();

	if (child.pid === undefined)
		throw new Error(`the verified-run supervisor for ${runDir} could not be started (${runtime.command})`);

	return child.pid;
}

export class LegacyVerifiedRunError extends Error {
	constructor(message: string) {
		super(message);
		this.name = "LegacyVerifiedRunError";
	}
}

function assertNotLegacyRun(manifest: VerifiedRunManifest, action: string) {
	if (!isLegacyVerifiedRun(manifest)) return;

	const folders = manifest.request.candidates.map((candidate) => candidate.worktree);
	const branches = manifest.request.candidates.map((candidate) => candidate.internalBranch);

	throw new LegacyVerifiedRunError(
		`Cannot ${action}: run ${manifest.runId} has run-record version ${manifest.version}; it was created by an earlier pi-subagents version that staged the winner into the parent checkout, and this version never drives such a run. ` +
			`Clean up by hand in ${manifest.request.sourceRepo}: remove the attempt worktree folders ${folders.join(", ")} (\`git worktree remove <folder>\`), and delete the branches ${branches.join(", ")} once nothing on them is needed.`,
	);
}

function needsSupervisor(manifest: VerifiedRunManifest) {
	const phase = verifiedRunPhase(manifest);

	return phase === "live" || phase === "cleaning";
}

export function respawnVerifiedSupervisor(runDir: string) {
	const manifest = readVerifiedRunManifest(runDir);

	if (!needsSupervisor(manifest)) {
		throw new Error(`Cannot respawn supervisor: run ${manifest.runId} is already ${manifest.state}.`);
	}

	if (manifest.lease && isPidAlive(manifest.lease.pid)) {
		throw new Error(`Cannot respawn supervisor for run ${manifest.runId}: pid ${manifest.lease.pid} is still alive.`);
	}

	assertNotLegacyRun(manifest, "replace the supervisor");

	const care = takeVerifiedRunCareLease(runDir);

	if (!care.taken) {
		throw new Error(
			`Cannot respawn supervisor for run ${manifest.runId}: pid ${care.holderPid ?? "unknown"} holds the care lease ` +
				"(a concurrent session is already replacing this supervisor).",
		);
	}

	spawnVerifiedSupervisor(runDir, manifest.leaseId);
}

export function retryVerifiedRunVerification(
	runDir: string,
	options: { verifier?: Partial<VerifiedRunManifest["request"]["verifier"]> } = {},
) {
	const manifest = readVerifiedRunManifest(runDir);

	assertVerificationRetryAllowed(manifest);
	assertNotLegacyRun(manifest, "retry verification");
	assertRetryableFailure(manifest);
	assertRetryArtifactsPresent(manifest);
	applyRetryVerifierOverride(manifest, options.verifier);

	rmSync(defaultVerifierCachePath(runDir), { force: true });
	manifest.state = "verifying";
	manifest.result = null;
	startNextGeneration(runDir, manifest);
}

function assertVerificationRetryAllowed(manifest: VerifiedRunManifest) {
	if (!isTerminalRunState(manifest.state)) {
		throw new Error(`Cannot retry verification: run ${manifest.runId} is still ${manifest.state}.`);
	}

	if (manifest.result?.ok) {
		throw new Error(`Cannot retry verification: run ${manifest.runId} already completed with a winner.`);
	}
}

function assertRetryableFailure(manifest: VerifiedRunManifest) {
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

function assertRetryArtifactsPresent(manifest: VerifiedRunManifest) {
	for (const spec of manifest.request.candidates) {
		if (!existsSync(spec.sessionFile)) {
			throw new Error(`Cannot retry verification: candidate session ${spec.sessionFile} is gone.`);
		}

		if (!existsSync(spec.worktree)) {
			throw new Error(`Cannot retry verification: candidate worktree ${spec.worktree} is gone.`);
		}
	}
}

function applyRetryVerifierOverride(
	manifest: VerifiedRunManifest,
	override?: Partial<VerifiedRunManifest["request"]["verifier"]>,
) {
	if (!override) return;

	const merged = { ...manifest.request.verifier, ...override };

	if (!merged.model?.trim() || !merged.criteriaPath?.trim()) {
		throw new Error("Cannot retry verification: the verifier override must keep a non-empty model and criteriaPath.");
	}

	manifest.request.verifier = merged;
}

export function isVerifiedRunOrphaned(manifest: VerifiedRunManifest) {
	return needsSupervisor(manifest) && !isPidAlive(manifest.lease?.pid);
}

function waitAborted(signal: AbortSignal | undefined) {
	return new Error(`verified-run wait aborted: ${signal?.reason ?? "aborted"}`);
}

export async function waitForVerifiedRunResult(
	runDir: string,
	options: { timeoutMs?: number; signal?: AbortSignal } = {},
) {
	const { timeoutMs, signal } = options;
	const deadline = timeoutMs ? Date.now() + timeoutMs : Number.POSITIVE_INFINITY;

	for (;;) {
		if (signal?.aborted) throw waitAborted(signal);
		const manifest = readVerifiedRunManifest(runDir);
		const phase = verifiedRunPhase(manifest);
		const cleaning = phase === "cleaning" && isPidAlive(manifest.lease?.pid);

		if (phase !== "live" && !cleaning) return manifest;

		if (Date.now() > deadline) {
			throw new Error(`Timed out waiting for verified run ${manifest.runId} (state ${manifest.state}).`);
		}

		try {
			// oxlint-disable-next-line no-await-in-loop -- poll: each read must follow the previous sleep.
			await sleep(RUN_POLL_MS, undefined, { signal });
		} catch {
			throw waitAborted(signal);
		}
	}
}

export function requestVerifiedRunCancel(runDir: string) {
	writeFileSync(verifiedRunFilePaths(runDir).cancelSentinel, `${new Date().toISOString()}\n`);
	const { lease } = readVerifiedRunManifest(runDir);

	if (!lease || !isPidAlive(lease.pid)) return;

	try {
		process.kill(lease.pid, "SIGTERM");
	} catch {
		// WARNING: the supervisor can exit between the check and the signal; the sentinel alone already asks for the cancel.
	}
}

function cancelHaltedRun(runDir: string, manifest: VerifiedRunManifest) {
	const halted = manifest.result;

	if (!halted?.failure) throw new Error(`Cannot cancel run ${manifest.runId}: it halted without a recorded failure.`);

	manifest.state = "cancelled";
	manifest.result = {
		ok: false,
		selection: null,
		apply: null,
		failure: {
			code: "cancelled",
			message: `run ${manifest.runId} was cancelled after its verification halted (${halted.failure.code}: ${halted.failure.message})`,
		},
		artifacts: halted.artifacts,
		elapsedMs: halted.elapsedMs,
		finishedAt: new Date().toISOString(),
	};
	startNextGeneration(runDir, manifest);
}

async function waitForAttemptCleanup(runDir: string, deadline: number) {
	for (;;) {
		const manifest = readVerifiedRunManifest(runDir);
		const gaveUp = manifest.lease !== null && !isPidAlive(manifest.lease.pid);

		if (verifiedRunPhase(manifest) !== "cleaning" || gaveUp) return manifest;

		if (Date.now() > deadline) throw new Error(`Timed out waiting for the attempt cleanup of run ${manifest.runId}.`);

		// oxlint-disable-next-line no-await-in-loop -- poll: each read must follow the previous sleep.
		await sleep(RUN_POLL_MS);
	}
}

interface CancelOutcome {
	outcome: "cancelled" | "already-terminal";
	manifest: VerifiedRunManifest;
}

export async function cancelVerifiedRun(runDir: string, options: { timeoutMs?: number } = {}) {
	const deadline = Date.now() + (options.timeoutMs ?? Number.POSITIVE_INFINITY);
	let manifest = readVerifiedRunManifest(runDir);

	while (verifiedRunPhase(manifest) === "halted" && isPidAlive(manifest.lease?.pid)) {
		if (Date.now() >= deadline) {
			throw new Error(`Cannot cancel run ${manifest.runId}: its supervisor (pid ${manifest.lease?.pid}) did not exit.`);
		}

		// oxlint-disable-next-line no-await-in-loop -- poll: each read must follow the previous sleep.
		await sleep(RUN_POLL_MS);
		manifest = readVerifiedRunManifest(runDir);
	}

	const phase = verifiedRunPhase(manifest);

	if (phase === "halted") {
		cancelHaltedRun(runDir, manifest);

		return {
			outcome: "cancelled",
			manifest: await waitForAttemptCleanup(runDir, deadline),
		} satisfies CancelOutcome;
	}

	if (phase !== "live") return { outcome: "already-terminal", manifest } satisfies CancelOutcome;

	requestVerifiedRunCancel(runDir);

	return { outcome: "cancelled", manifest: await waitForVerifiedRunResult(runDir, options) } satisfies CancelOutcome;
}

export function listVerifiedRuns(baseDir: string) {
	const root = resolveVerifiedRunsRoot(baseDir);

	if (!existsSync(root)) return [];

	return readdirSync(root, { withFileTypes: true })
		.filter((entry) => entry.isDirectory())
		.map((entry) => join(root, entry.name));
}
