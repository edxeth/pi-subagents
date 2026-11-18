import { createHash, randomUUID } from "node:crypto";
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { Value } from "typebox/value";
import type { TSchema } from "typebox";
import { parseJson, readJsonObject, isJsonObject, type JsonObject } from "../../session/session-json.ts";
import { atomicWriteFileSync } from "../supervisor/atomic-write.ts";
import { isPidAlive } from "../../runtime/pid-liveness.ts";
import type { MockVerifierConfig } from "../verifier/bridge-contract.ts";
import type {
	VerifiedAttemptCapture,
	VerifiedAttemptStopCapture,
	VerifiedRunHandoff,
	VerifiedRunLaunchSnapshot,
} from "./attempt-types.ts";
import { DELIVERY_LEASE_SCHEMA, DELIVERY_RECEIPT_SCHEMA, VERIFIED_RUN_MANIFEST_SCHEMA } from "./manifest-schema.ts";

export const VERIFIED_RUN_MANIFEST_VERSION = 4;

const LEGACY_VERIFIED_RUN_MANIFEST_VERSIONS: readonly number[] = [2, 3];

const VERIFIED_RUN_STATES = ["provisioning", "running", "verifying", "completed", "failed", "cancelled"] as const;

export type VerifiedRunState = (typeof VERIFIED_RUN_STATES)[number];

export function isLegacyVerifiedRun(manifest: Pick<VerifiedRunManifest, "version">) {
	return manifest.version < VERIFIED_RUN_MANIFEST_VERSION;
}

export function isTerminalRunState(state: VerifiedRunState) {
	return state === "completed" || state === "failed" || state === "cancelled";
}

class VerifiedRunError extends Error {
	constructor(message: string) {
		super(message);
		this.name = "VerifiedRunError";
	}
}

export interface VerifiedCandidateSpec {
	index: number;
	sessionFile: string;
	worktree: string;
	internalBranch: string;
	childId?: string;
	recordsFolder?: string;
	args: string[];
	env: Record<string, string>;
	launchEntryCount: number;
}

export interface VerifiedRunRequest {
	kind: "verified-fanout";
	name: string;
	title: string;
	piCommand: string;
	piCommandArgs: string[];
	taskArtifact: string;
	taskPrompt: string;
	sourceRepo: string;
	baseCommit: string;
	launchSnapshot?: VerifiedRunLaunchSnapshot;
	agent: string;
	candidateCount: number;
	candidates: VerifiedCandidateSpec[];
	verifier: {
		model: string;
		thinking: string | null;
		env: Record<string, string>;
		criteriaPath: string;
		mockVerifier?: MockVerifierConfig | null;
	};
	env: Record<string, string>;
	parentSessionId: string | null;
	authorizedRecipients?: string[];
	createdAt: string;
}

interface VerifiedRunDeliveryLease {
	sessionId: string;
	pid: number;
	generation: number;
	deliveryId: string;
	acquiredAt: string;
}

interface VerifiedRunDeliveryReceipt {
	sessionId: string;
	deliveryId: string;
	digest: string;
	deliveredAt: string;
}

type VerifiedRunLease = {
	pid: number;
	label: string;
	startedAt: string;
	heartbeatAt: string;
};

export interface VerifiedCandidateRuntime {
	index: number;
	pid: number | null;
	pgid: number;
	startedAt: string;
	exitCode: number | null;
	exitSignal: string | null;
	settled: boolean;
	error?: string;
	capture?: VerifiedAttemptStopCapture;
	captureError?: string;
	rescue?: { branch: string; commit: string };
}

type VerifiedRunFailure = { code: string; message: string };

export interface VerifiedRunSelection {
	winnerIndex: number;
	ranking: number[];
	scores: number[];
	criteria: string[];
	model: string;
	winnerSessionFile: string;
	winnerWorktree: string;
	winnerBranch: string;
	winnerCommit: string;
	winnerTreeHash: string;
	winnerChanged: boolean;
	winnerScore: number;
	winnerReport: string;
	winnerTrace: string;
	usage: { calls: number; inputTokens: number; outputTokens: number };
	distinctCandidates: number;
	collapsed: number[];
	equivalences: Array<{ candidate: number; equivalentTo: number }>;
	runnerUpSessionFiles: string[];
}

export interface VerifiedRunApply {
	applied: boolean;
	code: string;
	message: string;
	treeHash: string | null;
	worktreesRemoved: boolean;
	finishedAt: string;
}

export interface VerifiedRunResult {
	ok: boolean;
	selection: VerifiedRunSelection | null;
	failure: VerifiedRunFailure | null;
	apply: VerifiedRunApply | null;
	handoff?: VerifiedRunHandoff | null;
	attempts?: VerifiedAttemptCapture[];
	artifacts: { traces: string[]; report: string; ranking: string };
	elapsedMs: number;
	finishedAt: string;
}

export interface VerifiedRunManifest {
	version: number;
	runId: string;
	createdAt: string;
	updatedAt: string;
	state: VerifiedRunState;
	leaseId: string;
	lease: VerifiedRunLease | null;
	request: VerifiedRunRequest;
	candidates: VerifiedCandidateRuntime[];
	result: VerifiedRunResult | null;
	resultGeneration?: number;
	launchIntents?: number[];
}

export function verifiedRunFilePaths(runDir: string) {
	return {
		runDir,
		manifest: join(runDir, "manifest.json"),
		supervisorLog: join(runDir, "supervisor.log"),
		cancelSentinel: join(runDir, "cancel"),
		deliveryClaim: join(runDir, "delivery.claim"),
		deliveryLease: join(runDir, "delivery.lease"),
		deliveryReceipt: join(runDir, "delivery.receipt"),
		careLease: join(runDir, "care.lease"),
		report: join(runDir, "winner-report.md"),
		ranking: join(runDir, "ranking.json"),
		tracesDir: join(runDir, "traces"),
	};
}

export function readCheckedJsonFile<Schema extends TSchema>(path: string, schema: Schema) {
	const value = parseJson(readFileSync(path, "utf8"));

	if (!Value.Check(schema, value)) throw new VerifiedRunError(`${path} does not have the expected shape.`);

	return value;
}

function applyLegacyWriterDefaults(record: JsonObject) {
	const request = record.request;

	if (isJsonObject(request) && request.piCommandArgs === undefined) request.piCommandArgs = [];

	const selection = isJsonObject(record.result) ? record.result.selection : undefined;

	if (!isJsonObject(selection)) return;

	const usage = selection.usage;

	if (!isJsonObject(usage)) return;

	if (usage.inputTokens === undefined) usage.inputTokens = 0;

	if (usage.outputTokens === undefined) usage.outputTokens = 0;
}

function readVerifiedManifestFile(manifest: string) {
	try {
		return parseJson(readFileSync(manifest, "utf8"));
	} catch (error) {
		const missing = error instanceof Error && "code" in error && error.code === "ENOENT";
		const reason = missing ? "does not exist" : "is not valid JSON";
		const message = error instanceof Error ? error.message : String(error);
		throw new VerifiedRunError(`Verified-run manifest at ${manifest} ${reason} (${message}).`);
	}
}

function throwVerifiedRunSchemaError(manifest: string, record: JsonObject): never {
	const first = Value.Errors(VERIFIED_RUN_MANIFEST_SCHEMA, record)[0];
	const where = first ? ` (${first.instancePath || "/"}: ${first.message})` : "";
	throw new VerifiedRunError(`Verified-run manifest at ${manifest} does not have the verified-run shape${where}.`);
}

export function readVerifiedRunManifest(runDir: string) {
	const { manifest } = verifiedRunFilePaths(runDir);
	const parsed = readVerifiedManifestFile(manifest);

	const record = readJsonObject(parsed);

	const known =
		record.version === VERIFIED_RUN_MANIFEST_VERSION ||
		LEGACY_VERIFIED_RUN_MANIFEST_VERSIONS.some((v) => v === record.version);

	if (!known) {
		throw new VerifiedRunError(
			`Verified-run manifest at ${manifest} has version ${JSON.stringify(record.version)}; this build understands ${VERIFIED_RUN_MANIFEST_VERSION} (and legacy ${LEGACY_VERIFIED_RUN_MANIFEST_VERSIONS.join(", ")}).`,
		);
	}

	if (record.runId !== basename(runDir)) {
		throw new VerifiedRunError(
			`Verified-run manifest at ${manifest} names run ${JSON.stringify(record.runId)} but lives in ${runDir}.`,
		);
	}

	if (!isJsonObject(record.request) || record.request.kind !== "verified-fanout") {
		throw new VerifiedRunError(`Verified-run manifest at ${manifest} is missing its verified-fanout request.`);
	}

	applyLegacyWriterDefaults(record);

	if (!Value.Check(VERIFIED_RUN_MANIFEST_SCHEMA, record)) throwVerifiedRunSchemaError(manifest, record);

	return record;
}

export function writeVerifiedRunManifest(runDir: string, manifest: VerifiedRunManifest) {
	const paths = verifiedRunFilePaths(runDir);
	const next: VerifiedRunManifest = { ...manifest, updatedAt: new Date().toISOString() };
	atomicWriteFileSync(paths.manifest, `${JSON.stringify(next, null, "\t")}\n`);
}

export function isVerifiedRunDelivered(runDir: string) {
	return readVerifiedRunDeliveryReceipt(runDir) !== null;
}

export function verifiedRunResultGeneration(manifest: VerifiedRunManifest) {
	return manifest.resultGeneration ?? 1;
}

type VerifiedRunLeaseOutcome =
	| { acquired: true; deliveryId: string }
	| { acquired: false; reason: "delivered" | "live-lease" | "rotated" };

export function acquireVerifiedRunDeliveryLease(
	runDir: string,
	options: { sessionId: string; expectedGeneration?: number },
) {
	const currentGeneration = verifiedRunResultGeneration(readVerifiedRunManifest(runDir));

	if (options.expectedGeneration !== undefined && options.expectedGeneration !== currentGeneration) {
		return { acquired: false, reason: "rotated" } satisfies VerifiedRunLeaseOutcome;
	}

	const receipt = readVerifiedRunDeliveryReceipt(runDir);

	if (receipt && receipt.deliveryId.endsWith(`-g${currentGeneration}`)) {
		return { acquired: false, reason: "delivered" } satisfies VerifiedRunLeaseOutcome;
	}

	const manifest = readVerifiedRunManifest(runDir);
	const deliveryId = `${manifest.runId}-g${verifiedRunResultGeneration(manifest)}`;

	if (!reclaimStaleDeliveryLease(runDir, currentGeneration)) {
		return { acquired: false, reason: "live-lease" } satisfies VerifiedRunLeaseOutcome;
	}

	const lease: VerifiedRunDeliveryLease = {
		sessionId: options.sessionId,
		pid: process.pid,
		generation: verifiedRunResultGeneration(manifest),
		deliveryId,
		acquiredAt: new Date().toISOString(),
	};

	if (!createExclusiveDeliveryLease(runDir, lease)) {
		return { acquired: false, reason: "live-lease" } satisfies VerifiedRunLeaseOutcome;
	}

	return { acquired: true, deliveryId } satisfies VerifiedRunLeaseOutcome;
}

function reclaimStaleDeliveryLease(runDir: string, currentGeneration: number) {
	const paths = verifiedRunFilePaths(runDir);

	if (!existsSync(paths.deliveryLease)) return true;

	try {
		const lease = readCheckedJsonFile(paths.deliveryLease, DELIVERY_LEASE_SCHEMA);
		const holderAlive = lease.pid > 0 && isPidAlive(lease.pid);
		const staleGeneration = lease.generation !== currentGeneration;

		if (holderAlive && !staleGeneration) {
			return false;
		}

		rmSync(paths.deliveryLease, { force: true });
	} catch {
		rmSync(paths.deliveryLease, { force: true });
	}

	return true;
}

function createExclusiveDeliveryLease(runDir: string, lease: VerifiedRunDeliveryLease) {
	const paths = verifiedRunFilePaths(runDir);

	try {
		writeFileSync(paths.deliveryLease, `${JSON.stringify(lease, null, "\t")}\n`, { flag: "wx" });
	} catch (error) {
		if (!(error instanceof Error && "code" in error && error.code === "EEXIST")) throw error;

		return false;
	}

	return true;
}

export function writeVerifiedRunDeliveryReceipt(runDir: string, info: { sessionId: string; deliveryId: string }) {
	const manifest = readVerifiedRunManifest(runDir);

	if (!info.deliveryId.endsWith(`-g${verifiedRunResultGeneration(manifest)}`)) {
		throw new Error(
			`Refusing delivery receipt for ${info.deliveryId}: run ${manifest.runId} is at generation ` +
				`${verifiedRunResultGeneration(manifest)}; a late writer must not block the current result.`,
		);
	}

	const receipt: VerifiedRunDeliveryReceipt = {
		...info,
		digest: createHash("sha256")
			.update(JSON.stringify(manifest.result ?? null))
			.digest("hex"),
		deliveredAt: new Date().toISOString(),
	};

	writeFileSync(verifiedRunFilePaths(runDir).deliveryReceipt, `${JSON.stringify(receipt, null, "\t")}\n`, {
		flag: "wx",
	});
}

export function releaseVerifiedRunDeliveryLease(runDir: string, info: { sessionId: string; deliveryId: string }) {
	const paths = verifiedRunFilePaths(runDir);

	try {
		const lease = readCheckedJsonFile(paths.deliveryLease, DELIVERY_LEASE_SCHEMA);

		if (lease.sessionId === info.sessionId && lease.deliveryId === info.deliveryId) {
			rmSync(paths.deliveryLease, { force: true });
		}
	} catch {}
}

export function readVerifiedRunDeliveryReceipt(runDir: string) {
	try {
		return readCheckedJsonFile(verifiedRunFilePaths(runDir).deliveryReceipt, DELIVERY_RECEIPT_SCHEMA);
	} catch {
		return null;
	}
}

export function authorizedRecipientIds(manifest: VerifiedRunManifest) {
	const frozen = manifest.request.authorizedRecipients;

	if (Array.isArray(frozen) && frozen.length > 0) return frozen;

	return manifest.request.parentSessionId ? [manifest.request.parentSessionId] : [];
}

export function newVerifiedRunLeaseId() {
	return randomUUID().replace(/-/g, "").slice(0, 16);
}

export function isCandidateGroupAlive(pgid: number) {
	if (!pgid || pgid <= 0) return false;

	try {
		process.kill(-pgid, 0);

		return true;
	} catch (error) {
		return error instanceof Error && "code" in error && error.code === "EPERM";
	}
}
