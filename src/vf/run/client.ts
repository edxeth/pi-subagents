import { spawn } from "node:child_process";
import { existsSync, mkdirSync, openSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { isPidAlive } from "../../runtime/pid-liveness.ts";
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

function getVerifiedSupervisorEntry() {
	return fileURLToPath(new URL("../supervisor/verified-main.ts", import.meta.url));
}

function resolveVerifiedRunsRoot(baseDir: string) {
	return join(baseDir, "verified-runs");
}

export function verifiedRunDirFor(baseDir: string, runId: string) {
	return join(resolveVerifiedRunsRoot(baseDir), runId);
}

interface StartedVerifiedRun {
	runId: string;
	runDir: string;
	leaseId: string;
	manifestPath: string;
	supervisorPid: number;
}

export function startVerifiedRun(options: {
	baseDir: string;
	runId: string;
	request: VerifiedRunManifest["request"];
	env?: NodeJS.ProcessEnv;
}) {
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
		launchIntents: [],
	});
	const supervisorPid = spawnVerifiedSupervisor(runDir, leaseId, options.env);

	return {
		runId: options.runId,
		runDir,
		leaseId,
		manifestPath: paths.manifest,
		supervisorPid,
	} satisfies StartedVerifiedRun;
}

function isVerifiedRunCleanupPending(manifest: VerifiedRunManifest) {
	return !isLegacyVerifiedRun(manifest) && isFinalCleanupPending(manifest);
}

function isHaltedRun(manifest: VerifiedRunManifest) {
	return !isLegacyVerifiedRun(manifest) && isTerminalRunState(manifest.state) && !isVerifiedRunFinal(manifest);
}

function spawnVerifiedSupervisor(runDir: string, leaseId: string, env?: NodeJS.ProcessEnv) {
	const runtime = resolveSupervisorRuntime();
	const paths = verifiedRunFilePaths(runDir);
	const logFd = openSync(paths.supervisorLog, "a");

	const child = spawn(runtime.command, [...runtime.preArgs, getVerifiedSupervisorEntry(), runDir, leaseId], {
		detached: true,
		stdio: ["ignore", logFd, logFd],
		env: env ?? process.env,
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

export function respawnVerifiedSupervisor(runDir: string, options: { env?: NodeJS.ProcessEnv } = {}) {
	const manifest = readVerifiedRunManifest(runDir);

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

export function retryVerifiedRunVerification(
	runDir: string,
	options: { verifier?: Partial<VerifiedRunManifest["request"]["verifier"]>; env?: NodeJS.ProcessEnv } = {},
) {
	const manifest = readVerifiedRunManifest(runDir);

	assertVerificationRetryAllowed(manifest);
	assertNotLegacyRun(manifest, "retry verification");
	assertRetryableFailure(manifest);
	assertRetryArtifactsPresent(manifest);
	applyRetryVerifierOverride(manifest, options.verifier);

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

	return {
		runId: manifest.runId,
		runDir,
		leaseId,
		manifestPath: paths.manifest,
		supervisorPid,
	} satisfies StartedVerifiedRun;
}

function resetDeliveryArtifacts(runDir: string) {
	const paths = verifiedRunFilePaths(runDir);

	rmSync(paths.deliveryClaim, { force: true });
	rmSync(paths.deliveryLease, { force: true });
	rmSync(paths.deliveryReceipt, { force: true });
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

export interface VerifiedRunSnapshot {
	manifest: VerifiedRunManifest;
	supervisorAlive: boolean;
	delivered: boolean;
}

export function attachVerifiedRun(runDir: string) {
	const manifest = readVerifiedRunManifest(runDir);

	return {
		manifest,
		supervisorAlive: isPidAlive(manifest.lease?.pid),
		delivered: isVerifiedRunDelivered(runDir),
	} satisfies VerifiedRunSnapshot;
}

export function isVerifiedRunOrphaned(snapshot: VerifiedRunSnapshot) {
	if (isTerminalRunState(snapshot.manifest.state) && !isVerifiedRunCleanupPending(snapshot.manifest)) return false;

	return !snapshot.manifest.lease || !isPidAlive(snapshot.manifest.lease.pid);
}

export function waitForVerifiedRunResult(
	runDir: string,
	options: { timeoutMs?: number; pollMs?: number; signal?: AbortSignal } = {},
) {
	const pollMs = options.pollMs ?? 250;
	const deadline = options.timeoutMs ? Date.now() + options.timeoutMs : Number.POSITIVE_INFINITY;

	return new Promise<VerifiedRunManifest>((resolve, reject) => {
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

export function requestVerifiedRunCancel(runDir: string) {
	const paths = verifiedRunFilePaths(runDir);
	writeFileSync(paths.cancelSentinel, `${new Date().toISOString()}\n`);
	const manifest = readVerifiedRunManifest(runDir);

	if (manifest.lease && isPidAlive(manifest.lease.pid)) {
		try {
			process.kill(manifest.lease.pid, "SIGTERM");
		} catch {}
	}
}

function cancelHaltedRun(runDir: string, manifest: VerifiedRunManifest) {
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

async function waitForAttemptCleanup(runDir: string, pollMs: number, deadline: number) {
	for (;;) {
		const manifest = readVerifiedRunManifest(runDir);
		const gaveUp = manifest.lease !== null && !isPidAlive(manifest.lease.pid);

		if (!isVerifiedRunCleanupPending(manifest) || gaveUp) return manifest;

		if (Date.now() > deadline) throw new Error(`Timed out waiting for the attempt cleanup of run ${manifest.runId}.`);

		// oxlint-disable-next-line no-await-in-loop -- poll: each read must follow the previous sleep.
		await new Promise((resolve) => setTimeout(resolve, pollMs));
	}
}

export async function cancelVerifiedRun(runDir: string, options: { timeoutMs?: number; pollMs?: number } = {}) {
	const pollMs = options.pollMs ?? 250;
	const deadline = Date.now() + (options.timeoutMs ?? Number.POSITIVE_INFINITY);
	let manifest = readVerifiedRunManifest(runDir);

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

		return { outcome: "cancelled", manifest: await waitForAttemptCleanup(runDir, pollMs, deadline) } satisfies {
			outcome: "cancelled" | "already-terminal";
			manifest: VerifiedRunManifest;
		};
	} else if (isTerminalRunState(manifest.state)) {
		return { outcome: "already-terminal", manifest } satisfies {
			outcome: "cancelled" | "already-terminal";
			manifest: VerifiedRunManifest;
		};
	} else {
		requestVerifiedRunCancel(runDir);
	}

	const final = await waitForVerifiedRunResult(runDir, options);

	return { outcome: "cancelled", manifest: final } satisfies {
		outcome: "cancelled" | "already-terminal";
		manifest: VerifiedRunManifest;
	};
}

export function listVerifiedRuns(baseDir: string) {
	const root = resolveVerifiedRunsRoot(baseDir);

	if (!existsSync(root)) return [];

	return readdirSync(root, { withFileTypes: true })
		.filter((entry) => entry.isDirectory())
		.map((entry) => join(root, entry.name));
}
