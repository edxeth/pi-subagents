import { closeSync, existsSync, fsyncSync, openSync, readFileSync, renameSync, unlinkSync, writeSync } from "node:fs";
import { createHash } from "node:crypto";
import { randomUUID } from "node:crypto";
import { dirname, join } from "node:path";
import type { JsonObject, JsonValue } from "../../session/session-json.ts";

/**
 * Durable manifest for a supervised run.
 *
 * One detached supervisor process owns a run end-to-end. The manifest is the
 * single durable state machine: it is written atomically (write to a temp
 * file, fsync, rename) so a crash never leaves a half-written state, and it
 * records the request (self-contained, so a dead supervisor can be replaced),
 * the lease (which supervisor process owns the run right now), and the
 * terminal result. Delivery to a parent session is claimed exactly once via
 * an O_EXCL claim file.
 */

const MANIFEST_VERSION = 1;

export type SupervisorRunState = "running" | "completed" | "failed" | "cancelled";

export function isTerminalState(state: SupervisorRunState): boolean {
	return state === "completed" || state === "failed" || state === "cancelled";
}

export interface SupervisorLease {
	pid: number;
	leaseId: string;
	/** Runtime label the supervisor was spawned with (node/bun/...). */
	runtime: string;
	startedAt: string;
	heartbeatAt: string;
}

/** Tracked body process so a replacement supervisor can clean up a stale one. */
export interface SupervisorBodyProcess {
	pid: number;
	pgid: number;
	startedAt: string;
}

export interface ProcessRunRequest {
	kind: "process";
	command: string;
	args: string[];
	cwd?: string;
	env?: Record<string, string>;
	/** Wall-clock cap for the body process; exceeded = SIGTERM then SIGKILL. */
	timeoutMs?: number;
}

export type SupervisorRequest = ProcessRunRequest;

export interface SupervisorRunResult {
	ok: boolean;
	/** Process exit code when the body was a process. */
	exitCode?: number;
	/** Supervisor-level failure description (timeout, spawn error, crash). */
	error?: string;
	stdoutBytes: number;
	stderrBytes: number;
	finishedAt: string;
}

export interface SupervisorManifest {
	version: number;
	runId: string;
	createdAt: string;
	state: SupervisorRunState;
	/** Lease id the spawning parent generated; the supervisor must present it. */
	leaseId: string;
	/** Set by the owning supervisor when it claims the run; null until then. */
	lease: SupervisorLease | null;
	/** Body process bookkeeping (written by the supervisor). */
	body: SupervisorBodyProcess | null;
	request: SupervisorRequest;
	result: SupervisorRunResult | null;
}

export interface DeliveryClaim {
	claimedAt: string;
	pid: number;
	/** sha256 of the result JSON — ties the claim to one specific result. */
	digest: string;
}

// This module stays free of non-builtin imports (Typebox included): the detached
// supervisor process loads it outside the host's module resolution. The
// primitive guards below are therefore the only `typeof` checks; every shape
// guard composes them.

// oxlint-disable-next-line anti-slop/no-runtime-typeof -- dependency-free supervisor bootstrap
const isString = (value: JsonValue | undefined): value is string => typeof value === "string";

// oxlint-disable-next-line anti-slop/no-runtime-typeof -- dependency-free supervisor bootstrap
const isNumber = (value: JsonValue | undefined): value is number => typeof value === "number";

// oxlint-disable-next-line anti-slop/no-runtime-typeof -- dependency-free supervisor bootstrap
const isBoolean = (value: JsonValue | undefined): value is boolean => typeof value === "boolean";

function isRecord(value: JsonValue | undefined): value is JsonObject {
	// oxlint-disable-next-line anti-slop/no-runtime-typeof -- dependency-free supervisor bootstrap
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** True when the property is absent or satisfies the guard. */
function isAbsentOr(value: JsonValue | undefined, guard: (value: JsonValue | undefined) => boolean): boolean {
	return value === undefined || guard(value);
}

/** True when the property is absent, null, or satisfies the guard. */
function isNullOr(value: JsonValue | undefined, guard: (value: JsonValue | undefined) => boolean): boolean {
	return value === undefined || value === null || guard(value);
}

function isLease(value: JsonValue | undefined): value is JsonObject & SupervisorLease {
	return (
		isRecord(value) &&
		isNumber(value.pid) &&
		isString(value.leaseId) &&
		isString(value.runtime) &&
		isString(value.startedAt) &&
		isString(value.heartbeatAt)
	);
}

function isBody(value: JsonValue | undefined): value is JsonObject & SupervisorBodyProcess {
	return isRecord(value) && isNumber(value.pid) && isNumber(value.pgid) && isString(value.startedAt);
}

function isStringRecord(value: JsonValue | undefined): boolean {
	return isRecord(value) && Object.values(value).every(isString);
}

function isProcessRequest(value: JsonValue | undefined): value is JsonObject & ProcessRunRequest {
	return (
		isRecord(value) &&
		value.kind === "process" &&
		isString(value.command) &&
		Array.isArray(value.args) &&
		value.args.every(isString) &&
		isAbsentOr(value.cwd, isString) &&
		isAbsentOr(value.env, isStringRecord) &&
		isAbsentOr(value.timeoutMs, isNumber)
	);
}

function isRunResult(value: JsonValue | undefined): value is JsonObject & SupervisorRunResult {
	return (
		isRecord(value) &&
		isBoolean(value.ok) &&
		isAbsentOr(value.exitCode, isNumber) &&
		isAbsentOr(value.error, isString) &&
		isNumber(value.stdoutBytes) &&
		isNumber(value.stderrBytes) &&
		isString(value.finishedAt)
	);
}

function isRunState(value: JsonValue | undefined): value is SupervisorRunState {
	return value === "running" || value === "completed" || value === "failed" || value === "cancelled";
}

/** lease, body and result may be absent in a manifest an earlier writer produced. */
type StoredManifest = Omit<SupervisorManifest, "lease" | "body" | "result"> &
	Partial<Pick<SupervisorManifest, "lease" | "body" | "result">>;

/** The identity facts every stored manifest carries; the run-time blocks may be absent (legacy writers). */
function isStoredManifestIdentity(value: JsonObject): boolean {
	return (
		value.version === MANIFEST_VERSION &&
		isString(value.runId) &&
		isString(value.createdAt) &&
		isRunState(value.state) &&
		isString(value.leaseId)
	);
}

function isStoredManifest(value: JsonObject): value is JsonObject & StoredManifest {
	return (
		isStoredManifestIdentity(value) &&
		isNullOr(value.lease, isLease) &&
		isNullOr(value.body, isBody) &&
		isProcessRequest(value.request) &&
		isNullOr(value.result, isRunResult)
	);
}

function isDeliveryClaim(value: JsonValue | undefined): value is JsonObject & DeliveryClaim {
	return isRecord(value) && isString(value.claimedAt) && isNumber(value.pid) && isString(value.digest);
}

class ManifestError extends Error {
	constructor(message: string) {
		super(message);
		this.name = "ManifestError";
	}
}

export interface RunFilePaths {
	runDir: string;
	manifest: string;
	stdout: string;
	stderr: string;
	supervisorLog: string;
	cancelSentinel: string;
	deliveryClaim: string;
}

export function runFilePaths(runDir: string): RunFilePaths {
	return {
		runDir,
		manifest: join(runDir, "manifest.json"),
		stdout: join(runDir, "stdout.log"),
		stderr: join(runDir, "stderr.log"),
		supervisorLog: join(runDir, "supervisor.log"),
		cancelSentinel: join(runDir, "cancel"),
		deliveryClaim: join(runDir, "delivery.claim"),
	};
}

/**
 * Atomic file write: temp file in the same directory, fsync, rename over the
 * destination, then fsync the directory so the rename itself survives a
 * crash. Readers only ever see the old or the new file, never a partial one.
 */
export function atomicWriteFileSync(path: string, data: string): void {
	const tmp = join(dirname(path), `.${basenameOf(path)}.${process.pid}.${randomUUID().slice(0, 8)}.tmp`);
	const fd = openSync(tmp, "wx");

	try {
		writeSync(fd, data);
		fsyncSync(fd);
	} finally {
		closeSync(fd);
	}

	try {
		renameSync(tmp, path);
	} catch (error) {
		try {
			unlinkSync(tmp);
		} catch {
			// Best effort cleanup; the rename failure is the reported error.
		}

		throw error;
	}

	syncDirBestEffort(dirname(path));
}

function basenameOf(path: string): string {
	const parts = path.split(/[\\/]/);

	return parts[parts.length - 1] || "file";
}

function syncDirBestEffort(dir: string): void {
	try {
		const fd = openSync(dir, "r");

		try {
			fsyncSync(fd);
		} finally {
			closeSync(fd);
		}
	} catch {
		// Directory fsync is not supported everywhere (some filesystems, some
		// platforms); the rename is already durable on those that matter.
	}
}

export function writeManifest(runDir: string, manifest: SupervisorManifest): void {
	const paths = runFilePaths(runDir);
	atomicWriteFileSync(paths.manifest, `${JSON.stringify(manifest, null, "\t")}\n`);
}

/** Read and JSON-parse the manifest file, naming a missing file and bad JSON separately. */
function parseManifestFile(paths: RunFilePaths): JsonValue {
	if (!existsSync(paths.manifest)) {
		throw new ManifestError(`No supervised-run manifest at ${paths.manifest}.`);
	}

	try {
		return JSON.parse(readFileSync(paths.manifest, "utf8"));
	} catch (error) {
		const reason = error instanceof Error ? error.message : String(error);
		throw new ManifestError(`Manifest at ${paths.manifest} is not valid JSON: ${reason}`);
	}
}

/**
 * Checks run from the cheapest identity facts to the full shape so each
 * failure keeps its own message: wrong version, then missing identity, then
 * a malformed body.
 */
function assertManifestIdentity(record: JsonObject, paths: RunFilePaths): void {
	if (record.version !== MANIFEST_VERSION) {
		throw new ManifestError(
			`Manifest at ${paths.manifest} has version ${JSON.stringify(record.version)}; this supervisor understands version ${MANIFEST_VERSION}.`,
		);
	}

	const request = isRecord(record.request) ? record.request : {};

	if (!record.runId || !record.leaseId || !request.kind) {
		throw new ManifestError(`Manifest at ${paths.manifest} is missing runId, leaseId, or request.`);
	}
}

/** Legacy writers may omit lease/body/result; the interface requires them, defaulted to null. */
function withAbsentBlockDefaults(record: JsonObject & StoredManifest): SupervisorManifest {
	// Extra fields from other writers ride along untouched through update.
	return { ...record, lease: record.lease ?? null, body: record.body ?? null, result: record.result ?? null };
}

export function readManifest(runDir: string): SupervisorManifest {
	const paths = runFilePaths(runDir);
	const parsed = parseManifestFile(paths);
	const record = isRecord(parsed) ? parsed : {};

	assertManifestIdentity(record, paths);

	if (!isStoredManifest(record)) {
		throw new ManifestError(
			`Manifest at ${paths.manifest} does not have the supervised-run manifest shape (state, lease, body, request, or result is malformed).`,
		);
	}

	return withAbsentBlockDefaults(record);
}

/** Read-modify-write the manifest. Single-writer per lease; atomic per write. */
export function updateManifest(
	runDir: string,
	mutate: (manifest: SupervisorManifest) => void | Promise<void>,
): SupervisorManifest {
	const manifest = readManifest(runDir);
	const promise = mutate(manifest);

	if (promise instanceof Promise) throw new ManifestError("updateManifest mutator must be synchronous");
	writeManifest(runDir, manifest);

	return manifest;
}

interface DeliveryClaimOutcome {
	claimed: boolean;
	claim: DeliveryClaim;
}

/** Read a delivery claim file. Throws on unreadable, malformed, or wrongly shaped content. */
export function readDeliveryClaimFile(path: string): DeliveryClaim {
	const claim: JsonValue = JSON.parse(readFileSync(path, "utf8"));

	if (!isDeliveryClaim(claim)) throw new ManifestError(`Delivery claim at ${path} is malformed.`);

	return claim;
}

function digestResult(result: SupervisorRunResult | null): string {
	return createHash("sha256")
		.update(JSON.stringify(result ?? null))
		.digest("hex");
}

/**
 * Claim the result for delivery exactly once. O_EXCL create is atomic on
 * POSIX: exactly one caller wins, every later caller sees the existing claim.
 */
export function claimDelivery(runDir: string, result: SupervisorRunResult | null): DeliveryClaimOutcome {
	const paths = runFilePaths(runDir);

	if (existsSync(paths.deliveryClaim)) {
		return { claimed: false, claim: readDeliveryClaimFile(paths.deliveryClaim) };
	}

	const claim: DeliveryClaim = {
		claimedAt: new Date().toISOString(),
		pid: process.pid,
		digest: digestResult(result),
	};

	try {
		const fd = openSync(paths.deliveryClaim, "wx");

		try {
			const data = `${JSON.stringify(claim, null, "\t")}\n`;
			writeSync(fd, data);
			fsyncSync(fd);
		} finally {
			closeSync(fd);
		}

		syncDirBestEffort(runDir);

		return { claimed: true, claim };
	} catch (error) {
		if (error instanceof Error && "code" in error && error.code === "EEXIST") {
			return { claimed: false, claim: readDeliveryClaimFile(paths.deliveryClaim) };
		}

		throw error;
	}
}

/** Liveness of a pid: false only when the pid definitively does not exist. */
export function isPidAlive(pid: number | null | undefined): boolean {
	if (!pid || pid <= 0) return false;

	try {
		process.kill(pid, 0);

		return true;
	} catch (error) {
		return error instanceof Error && "code" in error && error.code === "EPERM";
	}
}

/** A lease is stale when its supervisor is dead AND its heartbeat is old. */
export function isLeaseStale(manifest: SupervisorManifest, now = Date.now(), maxAgeMs = 30_000): boolean {
	if (!manifest.lease) return true;

	if (isPidAlive(manifest.lease.pid)) return false;
	const heartbeat = Date.parse(manifest.lease.heartbeatAt);

	if (Number.isNaN(heartbeat)) return true;

	return now - heartbeat > maxAgeMs;
}
