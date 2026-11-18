import { createHash, randomUUID } from "node:crypto";
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { Value } from "typebox/value";
import type { Static, TSchema } from "typebox";
import {
	parseJson,
	readJsonObject,
	isJsonObject,
	type JsonObject,
	type JsonValue,
} from "../../session/session-json.ts";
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

/**
 * Durable manifest contract for a verified fan-out run (ticket 07).
 *
 * One detached supervisor process owns one run end-to-end. The manifest is
 * the durable state machine a reattaching parent reads after quit/reload:
 * candidates keep running under the supervisor, and the terminal outcome is
 * collected from here exactly once via the delivery claim.
 */

/**
 * Written version. Version 4 changed the integration semantics: attempts run
 * in child worktrees made from one launch snapshot, and the winner's branch is handed back instead of being staged in the parent
 * checkout. Builds before it reject 4, so their supervisor code never drives
 * such a run.
 */
export const VERIFIED_RUN_MANIFEST_VERSION = 4;

/**
 * Versions written before version 4, which staged the winner into the
 * parent checkout: 2 (pre-recipient-freeze runs) and 3. They are read and
 * their outcome is rendered as before; this build never drives them.
 */
const LEGACY_VERIFIED_RUN_MANIFEST_VERSIONS: readonly number[] = [2, 3];

const VERIFIED_RUN_STATES = ["provisioning", "running", "verifying", "completed", "failed", "cancelled"] as const;

export type VerifiedRunState = (typeof VERIFIED_RUN_STATES)[number];

/** A run written before version 4: it staged its winner, and this build never drives it. */
export function isLegacyVerifiedRun(manifest: Pick<VerifiedRunManifest, "version">): boolean {
	return manifest.version < VERIFIED_RUN_MANIFEST_VERSION;
}

export function isTerminalRunState(state: VerifiedRunState): boolean {
	return state === "completed" || state === "failed" || state === "cancelled";
}

class VerifiedRunError extends Error {
	constructor(message: string) {
		super(message);
		this.name = "VerifiedRunError";
	}
}

/** Per-candidate spawn spec, frozen into the request before any spend. */
export interface VerifiedCandidateSpec {
	/** 1-based candidate index. */
	index: number;
	/** Candidate session JSONL (unique per candidate; parent-resolved). */
	sessionFile: string;
	/** Absolute path of this candidate's git worktree (deterministic name). */
	worktree: string;
	/**
	 * The attempt branch. Version 4: `verifier/<title slug>-<run suffix>/attempt-<i>` (`vfAttemptBranchName`),
	 * or `pi-subagents/vf/<run>/w<i>` for a run started before that name; earlier versions: `vf/<run>/w<i>`.
	 */
	internalBranch: string;
	/** Version 4: the attempt's child id, the short form of the random id in its session file name. */
	childId?: string;
	/** Version 4: the attempt's records folder, `<commonDir>/pi-subagents/<childId>`. */
	recordsFolder?: string;
	/** Complete argv for the candidate pi process (after the shared piCommand). */
	args: string[];
	/** Per-candidate env overlay on top of the frozen base env (includes PI_SUBAGENT_SESSION). */
	env: Record<string, string>;
	/** Number of session entries present before the candidate starts. */
	launchEntryCount: number;
}

/**
 * Self-contained run request. Everything the supervisor needs is frozen here
 * by the launching parent: a crashed supervisor can be replaced and the run
 * re-driven from this file alone.
 */
export interface VerifiedRunRequest {
	kind: "verified-fanout";
	/** Logical-child identity (tool name/title) for reattach delivery. */
	name: string;
	title: string;
	/** Resolved pi invocation (command resolved in the parent process). */
	piCommand: string;
	/** Prefix words between the command and the per-candidate argv (multi-word PI_SUBAGENT_PI_COMMAND, script path). */
	piCommandArgs: string[];
	/** Frozen prompt artifact consumed via @path by every candidate. */
	taskArtifact: string;
	/** The byte-identical full task text (also the verifier `problem`). */
	taskPrompt: string;
	/** Top-level folder of the parent checkout; candidates spawn with per-candidate worktree cwds. */
	sourceRepo: string;
	/** HEAD of the parent checkout at launch (versions 2 and 3: the clean base the winner was staged onto). */
	baseCommit: string;
	/** Version 4: the launch snapshot every attempt starts from, and where the attempts' worktrees live. */
	launchSnapshot?: VerifiedRunLaunchSnapshot;
	agent: string;
	/** Candidate count (spec list length must match). */
	candidateCount: number;
	candidates: VerifiedCandidateSpec[];
	/** Verifier resolution (model + criteria), frozen before any spend. */
	verifier: {
		model: string;
		thinking: string | null;
		env: Record<string, string>;
		criteriaPath: string;
		/** Test seam mirroring the ticket-05 bridge mock; never set by production launch paths. */
		mockVerifier?: MockVerifierConfig | null;
	};
	/** Full candidate env (deny-filtered parent snapshot + launch env), frozen. */
	env: Record<string, string>;
	/** Parent session that started the run (reattach addressing). */
	parentSessionId: string | null;
	/** Sessions allowed to receive the report, frozen at launch (origin plus
	 * ancestors). Legacy runs without this list fall back to parentSessionId
	 * alone; runs with neither are manual-delivery-only. */
	authorizedRecipients?: string[];
	createdAt: string;
}

/**
 * Delivery lease: one session at a time may run the delivery handshake.
 * Unlike the legacy O_EXCL claim, a lease whose holder died (process gone)
 * or whose result generation rotated is reclaimable, so a crash between
 * lease and send can never strand a result.
 */
interface VerifiedRunDeliveryLease {
	sessionId: string;
	pid: number;
	generation: number;
	deliveryId: string;
	acquiredAt: string;
}

/** Durable proof the report reached a session; written only after the
 * receiving session persisted the deliveryId. Exactly-once delivery. */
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

/** Live candidate bookkeeping written by the owning supervisor. */
export interface VerifiedCandidateRuntime {
	index: number;
	pid: number | null;
	pgid: number;
	startedAt: string;
	/** Null until the supervisor observes the process settle. */
	exitCode: number | null;
	exitSignal: string | null;
	settled: boolean;
	/** Spawn/adoption/timeout failure reason, if any. */
	error?: string;
	/** Version 4: the capture made when the attempt stopped; absent until then. */
	capture?: VerifiedAttemptStopCapture;
	/** Version 4: why the stopped attempt has no capture on its branch (not proven stopped, rescued, refused). */
	captureError?: string;
	/** Version 4: where the stop capture saved an attempt that had left its branch; its folder stays. */
	rescue?: { branch: string; commit: string };
}

type VerifiedRunFailure = { code: string; message: string };

export interface VerifiedRunSelection {
	winnerIndex: number;
	/** Ranking as candidate indices, winner first (bridge echo, validated). */
	ranking: number[];
	scores: number[];
	/** Criteria ids the verifier scored against. */
	criteria: string[];
	model: string;
	winnerSessionFile: string;
	winnerWorktree: string;
	winnerBranch: string;
	/** Internal snapshot commit of the winner (cherry-picked by the apply gate). */
	winnerCommit: string;
	winnerTreeHash: string;
	winnerChanged: boolean;
	/** Winner's verifier score in [0,1] (logprob expectation aggregate). */
	winnerScore: number;
	winnerReport: string;
	winnerTrace: string;
	/** Verifier token usage of the selection tournament. */
	usage: { calls: number; inputTokens: number; outputTokens: number };
	distinctCandidates: number;
	/** Candidate indices collapsed as exact duplicates (same tree + report). */
	collapsed: number[];
	/** Exact-duplicate equivalence report: each collapsed candidate and the
	 * distinct representative it is equivalent to (same tree + report hash). */
	equivalences: Array<{ candidate: number; equivalentTo: number }>;
	runnerUpSessionFiles: string[];
}

/** Legacy (versions 2 and 3) outcome of the guarded winner application; version 4 never stages anything. */
export interface VerifiedRunApply {
	applied: boolean;
	/** "applied" on success; otherwise the fail-closed skip code (source-drift, apply-conflict, ...). */
	code: string;
	message: string;
	/** Staged tree hash after a successful apply (equals the winner tree). */
	treeHash: string | null;
	/** True when the candidate worktree directories were removed after a successful apply. */
	worktreesRemoved: boolean;
	finishedAt: string;
}

export interface VerifiedRunResult {
	ok: boolean;
	selection: VerifiedRunSelection | null;
	failure: VerifiedRunFailure | null;
	/** Legacy guarded winner application result; version 4 writes null. */
	apply: VerifiedRunApply | null;
	/** Version 4: the winner's handoff; null when the run has no winner. */
	handoff?: VerifiedRunHandoff | null;
	/** Version 4: the capture of every attempt, written once the run is final. */
	attempts?: VerifiedAttemptCapture[];
	/** Relative artifact names inside the run dir (traces/<i>.txt etc.). */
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
	/** Lease id the spawning parent generated; the supervisor must present it. */
	leaseId: string;
	lease: VerifiedRunLease | null;
	request: VerifiedRunRequest;
	/** Candidate process bookkeeping (written by the owning supervisor). */
	candidates: VerifiedCandidateRuntime[];
	result: VerifiedRunResult | null;
	/** Verification attempt counter; a retry rotates the deliverable result. */
	resultGeneration?: number;
	/**
	 * Version 4: the attempts whose launch began, each written before its spawn. An attempt not
	 * listed never started; one listed without a runtime entry may have started. A record without the list proves neither.
	 */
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

/** Read a JSON file and prove it matches `schema`. Throws on unreadable, malformed, or wrongly shaped content. */
export function readCheckedJsonFile<Schema extends TSchema>(path: string, schema: Schema): Static<Schema> {
	const value = parseJson(readFileSync(path, "utf8"));

	if (!Value.Check(schema, value)) throw new VerifiedRunError(`${path} does not have the expected shape.`);

	return value;
}

/**
 * Fill the fields that older writers never wrote, before the shape check.
 * The version-2 writer (through ticket 08) predates `request.piCommandArgs`
 * — its candidates spawned with the bare `piCommand` — and predates
 * recipient freezing (`authorizedRecipients` stays optional in the schema).
 * Selection usage can also be stored without its token counts: the verifier
 * bridge has only ever been required to echo `usage.calls`, those writers
 * copied the unreported counts as undefined, and JSON.stringify omits
 * undefined. The defaults restore the old semantics exactly: an empty argv
 * prefix reproduces the old spawn, and 0 is the current writer's own
 * normalization for an unreported count. Only absence is filled, so a
 * stored field with a wrong type still fails the shape check.
 */
function applyLegacyWriterDefaults(record: JsonObject): void {
	const request = record.request;

	if (isJsonObject(request) && request.piCommandArgs === undefined) request.piCommandArgs = [];

	const selection = isJsonObject(record.result) ? record.result.selection : undefined;

	if (!isJsonObject(selection)) return;

	const usage = selection.usage;

	if (!isJsonObject(usage)) return;

	if (usage.inputTokens === undefined) usage.inputTokens = 0;

	if (usage.outputTokens === undefined) usage.outputTokens = 0;
}

/**
 * Every non-empty JSONL line of the run manifest, naming a missing file and
 * bad JSON separately so each failure keeps its own message.
 */
function readVerifiedManifestFile(manifest: string): JsonValue {
	try {
		return parseJson(readFileSync(manifest, "utf8"));
	} catch (error) {
		const missing = error instanceof Error && "code" in error && error.code === "ENOENT";
		const reason = missing ? "does not exist" : "is not valid JSON";
		const message = error instanceof Error ? error.message : String(error);
		throw new VerifiedRunError(`Verified-run manifest at ${manifest} ${reason} (${message}).`);
	}
}

/**
 * Report the first schema error of a record that failed the verified-run shape
 * check. Called only after `Value.Check` already said no.
 */
function throwVerifiedRunSchemaError(manifest: string, record: JsonObject): never {
	const first = Value.Errors(VERIFIED_RUN_MANIFEST_SCHEMA, record)[0];
	const where = first ? ` (${first.instancePath || "/"}: ${first.message})` : "";
	throw new VerifiedRunError(`Verified-run manifest at ${manifest} does not have the verified-run shape${where}.`);
}

export function readVerifiedRunManifest(runDir: string): VerifiedRunManifest {
	const { manifest } = verifiedRunFilePaths(runDir);
	const parsed = readVerifiedManifestFile(manifest);

	// Checks run from the cheapest identity facts to the full shape so each
	// failure keeps its own message: wrong version, wrong directory, missing
	// request, then a malformed body.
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

	// Historical writers may omit fields the interfaces now require; restore
	// them before the strict whole-record check so previously readable runs
	// stay readable without loosening the check for anything stored.
	applyLegacyWriterDefaults(record);

	if (!Value.Check(VERIFIED_RUN_MANIFEST_SCHEMA, record)) throwVerifiedRunSchemaError(manifest, record);

	return record;
}

export function writeVerifiedRunManifest(runDir: string, manifest: VerifiedRunManifest): void {
	const paths = verifiedRunFilePaths(runDir);
	const next: VerifiedRunManifest = { ...manifest, updatedAt: new Date().toISOString() };
	atomicWriteFileSync(paths.manifest, `${JSON.stringify(next, null, "\t")}\n`);
}

export function isVerifiedRunDelivered(runDir: string): boolean {
	// Only a receipt proves delivery; a bare legacy claim does not.
	return readVerifiedRunDeliveryReceipt(runDir) !== null;
}

/** The deliverable result generation (legacy manifests predate retries). */
export function verifiedRunResultGeneration(manifest: VerifiedRunManifest): number {
	return manifest.resultGeneration ?? 1;
}

export type VerifiedRunLeaseOutcome =
	| { acquired: true; deliveryId: string }
	| { acquired: false; reason: "delivered" | "live-lease" | "rotated" };

/**
 * Acquire (or re-enter) the delivery lease for this run. Refuses when the
 * receipt already exists (exactly-once) or when another live session holds
 * the lease. A lease from a dead holder, or one keyed to a rotated result
 * generation, is reclaimed instead of honored.
 */
export function acquireVerifiedRunDeliveryLease(
	runDir: string,
	options: { sessionId: string; expectedGeneration?: number },
): VerifiedRunLeaseOutcome {
	// Only a receipt for the CURRENT generation proves delivery. A bare legacy
	// claim does not: a crashed live watcher could write the claim and die
	// before anything was sent, so it stays reclaimable instead of stranding
	// the report.
	const currentGeneration = verifiedRunResultGeneration(readVerifiedRunManifest(runDir));

	if (options.expectedGeneration !== undefined && options.expectedGeneration !== currentGeneration) {
		// The result rotated (retry) between the caller's snapshot and this
		// acquisition: the caller holds a stale report and must not deliver it.
		return { acquired: false, reason: "rotated" };
	}

	const receipt = readVerifiedRunDeliveryReceipt(runDir);

	if (receipt && receipt.deliveryId.endsWith(`-g${currentGeneration}`)) {
		return { acquired: false, reason: "delivered" };
	}

	const manifest = readVerifiedRunManifest(runDir);
	const deliveryId = `${manifest.runId}-g${verifiedRunResultGeneration(manifest)}`;

	if (!reclaimStaleDeliveryLease(runDir, currentGeneration)) {
		return { acquired: false, reason: "live-lease" };
	}

	const lease: VerifiedRunDeliveryLease = {
		sessionId: options.sessionId,
		pid: process.pid,
		generation: verifiedRunResultGeneration(manifest),
		deliveryId,
		acquiredAt: new Date().toISOString(),
	};

	if (!createExclusiveDeliveryLease(runDir, lease)) {
		return { acquired: false, reason: "live-lease" };
	}

	return { acquired: true, deliveryId };
}

/**
 * Reclaim a stale or unreadable delivery lease: unlink it so the caller can
 * exclusive-create. Returns false when a live holder blocks the takeover.
 */
function reclaimStaleDeliveryLease(runDir: string, currentGeneration: number): boolean {
	const paths = verifiedRunFilePaths(runDir);

	if (!existsSync(paths.deliveryLease)) return true;

	try {
		const lease = readCheckedJsonFile(paths.deliveryLease, DELIVERY_LEASE_SCHEMA);
		const holderAlive = lease.pid > 0 && isPidAlive(lease.pid);
		const staleGeneration = lease.generation !== currentGeneration;

		if (holderAlive && !staleGeneration) {
			// A live holder blocks every contender, including the same
			// session id in another process. A lease from a rotated
			// generation never blocks the current result: its holder can
			// no longer write a receipt (generation-fenced), so it is
			// reclaimable regardless of liveness.
			return false;
		}

		// Dead holder: unlink, then exclusive-create. A contender that
		// wins the unlink→create gap makes our create fail with EEXIST;
		// the loser backs off and its next attempt reclaims a dead holder.
		rmSync(paths.deliveryLease, { force: true });
	} catch {
		// Unreadable lease: reclaim rather than strand the result.
		rmSync(paths.deliveryLease, { force: true });
	}

	return true;
}

/** Exclusive-create the delivery lease; false means a contender won the unlink→create race. */
function createExclusiveDeliveryLease(runDir: string, lease: VerifiedRunDeliveryLease): boolean {
	const paths = verifiedRunFilePaths(runDir);

	try {
		writeFileSync(paths.deliveryLease, `${JSON.stringify(lease, null, "\t")}\n`, { flag: "wx" });
	} catch (error) {
		if (!(error instanceof Error && "code" in error && error.code === "EEXIST")) throw error;

		// Lost the takeover race; back off. The winner is live from our point
		// of view either way: it unlinked a stale lease and created its own.
		return false;
	}

	return true;
}

export function writeVerifiedRunDeliveryReceipt(runDir: string, info: { sessionId: string; deliveryId: string }): void {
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

/** Release a lease this session owns (owner token + delivery id). A lease
 * held by anyone else, or already rotated, is left untouched. */
export function releaseVerifiedRunDeliveryLease(runDir: string, info: { sessionId: string; deliveryId: string }): void {
	const paths = verifiedRunFilePaths(runDir);

	try {
		const lease = readCheckedJsonFile(paths.deliveryLease, DELIVERY_LEASE_SCHEMA);

		if (lease.sessionId === info.sessionId && lease.deliveryId === info.deliveryId) {
			rmSync(paths.deliveryLease, { force: true });
		}
	} catch {
		// absent or unreadable: nothing to release
	}
}

export function readVerifiedRunDeliveryReceipt(runDir: string): Static<typeof DELIVERY_RECEIPT_SCHEMA> | null {
	try {
		return readCheckedJsonFile(verifiedRunFilePaths(runDir).deliveryReceipt, DELIVERY_RECEIPT_SCHEMA);
	} catch {
		return null;
	}
}

/**
 * Sessions allowed to receive this run's report. Runs launched before
 * recipient freezing record only `parentSessionId`; those deliver to that
 * session alone. Runs with no recorded origin are manual-delivery-only.
 */
export function authorizedRecipientIds(manifest: VerifiedRunManifest): string[] {
	const frozen = manifest.request.authorizedRecipients;

	if (Array.isArray(frozen) && frozen.length > 0) return frozen;

	return manifest.request.parentSessionId ? [manifest.request.parentSessionId] : [];
}

export function newVerifiedRunLeaseId(): string {
	return randomUUID().replace(/-/g, "").slice(0, 16);
}

/** Process-group liveness of a candidate (pgid == pid because spawns are detached). */
export function isCandidateGroupAlive(pgid: number): boolean {
	if (!pgid || pgid <= 0) return false;

	try {
		process.kill(-pgid, 0);

		return true;
	} catch (error) {
		return error instanceof Error && "code" in error && error.code === "EPERM";
	}
}
