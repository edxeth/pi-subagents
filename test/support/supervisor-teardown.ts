import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { join } from "node:path";
import { type SupervisorRequest } from "../../src/vf/supervisor/manifest.ts";
import { startSupervisedRun } from "../../src/vf/supervisor/run-client.ts";
import { getSupervisorMainPath, resolveSupervisorRuntime } from "../../src/vf/supervisor/spawn.ts";
import { isJsonObject, parseJson, readJsonNumber, readJsonString } from "../../src/session/session-json.ts";

/**
 * Test-owned teardown for detached supervisor runs.
 *
 * A supervised run outlives the test that started it: the supervisor is
 * detached, and its body is a detached process group. When a test fails (or a
 * requested mutation breaks a supervisor mid-run), the run's processes would
 * otherwise outlive the test process with no cleanup identity. This module is
 * the ownership boundary for that:
 *
 * - `ownedBodyRequest` wraps a `node -e` body so the body writes its own
 *   `{ pid, token }` marker and carries the token as an exact argv element.
 * - `startOwnedSupervisedRun` / `registerOwnedRun` track launched runs.
 * - `teardownOwnedSupervisors` verifies each registered process against
 *   first-party identity (exact supervisor argv, marker pid + token argv,
 *   zombie group leadership) and terminates only what it can prove it owns.
 *   A live process whose argv does not match is never signalled, and a body
 *   whose marker never arrives is retained as a pending record with an
 *   explicit warning instead of being declared clean.
 *
 * All liveness/group probes here are built-in (`kill(pid | -pgid, 0)`, and
 * `ps -o stat= -o pgid=` / `ps -o command=` for state, group and argv, the same
 * on Linux and macOS): cleanup must stay independent of the manifest module
 * so that a mutation of `isPidAlive` cannot disable teardown.
 */

const OWNED_BODY_MARKER_NAME = "owned-body-marker.json";

/** Env key carrying the marker path into the wrapped body process. */
export const OWNED_BODY_MARKER_ENV = "VF_OWNED_BODY_MARKER";

export interface OwnedBodyMarker {
	pid: number;
	token: string;
}

/** How a registered supervisor process was settled by teardown. */
export type SupervisorTeardownOutcome =
	| "terminated"
	| "already-dead"
	| "identity-mismatch"
	| "not-captured"
	| "survived-kill";

/** How a registered body (or body group) was settled by teardown. */
export type BodyTeardownOutcome =
	| "terminated"
	| "already-dead"
	| "leaderless-group-terminated"
	| "zombie-group-terminated"
	| "argv-mismatch"
	| "unverified-identity"
	| "no-marker"
	| "not-owned"
	| "survived-kill";

export interface OwnedTeardownRecord {
	runDir: string;
	supervisorPid: number;
	supervisorOutcome: SupervisorTeardownOutcome;
	bodyOutcome: BodyTeardownOutcome;
	/** Why a live process was refused, or why cleanup stayed incomplete. */
	warnings: string[];
}

/** A body whose ownership marker never arrived; retained, never declared clean. */
export interface PendingOwnedBody {
	runDir: string;
	markerPath: string;
}

export interface OwnedTeardownResult {
	records: OwnedTeardownRecord[];
	pending: PendingOwnedBody[];
}

export interface OwnedSupervisedRun {
	runDir: string;
	supervisorPid: number;
	leaseId: string;
	/** Marker the wrapped body writes itself; null when the body is unmarked. */
	bodyMarkerPath: string | null;
}

/** A run launched through this fixture: the full started surface is preserved. */
export interface RegisteredSupervisedRun extends OwnedSupervisedRun {
	supervisorLogPath: string;
}

const SUPERVISOR_TERM_GRACE_MS = 2_000;

const GROUP_TERM_GRACE_MS = 2_000;

const KILL_SETTLE_MS = 500;

const POLL_INTERVAL_MS = 50;

const LATE_MARKER_WAIT_MS = 3_000;

const MARKER_WAIT_MS = 10_000;

/** Marker path under a fixture root for an owned body. */
export function ownedBodyMarkerPath(baseDir: string): string {
	return join(baseDir, OWNED_BODY_MARKER_NAME);
}

/** Fresh first-party token tying a body's marker to its argv. */
export function ownedBodyToken(): string {
	return `vf-owned-${randomBytes(8).toString("hex")}`;
}

const OWNED_MARKER_WRITER_PRELUDE = (delayMs: number): string => {
	const writeCall = delayMs > 0 ? `setTimeout(writeOwnedBodyMarker, ${delayMs});` : "writeOwnedBodyMarker();";

	return `const ownedBodyFs = require("node:fs");
const writeOwnedBodyMarker = () => ownedBodyFs.writeFileSync(process.env.${OWNED_BODY_MARKER_ENV}, JSON.stringify({ pid: process.pid, token: process.argv[process.argv.length - 1] }));
${writeCall}`;
};

/**
 * Wrap a `node -e` body so it writes its own `{ pid, token }` marker and
 * carries the token as an exact argv element. The body owns the capture:
 * ownership survives supervisor death because the body itself proves it.
 */
export function ownedBodyRequest(request: SupervisorRequest, ownership: OwnedBodyOptions): SupervisorRequest {
	if (request.kind !== "process") {
		throw new Error("ownedBodyRequest wraps process requests only");
	}

	const scriptIndex = request.args.indexOf("-e");
	const script = scriptIndex >= 0 ? request.args[scriptIndex + 1] : undefined;

	if (request.command !== process.execPath || script === undefined) {
		throw new Error("ownedBodyRequest wraps `node -e` bodies; the wrapped body must write its own marker");
	}

	const delayMs = Math.max(0, Math.trunc(ownership.markerDelayMs ?? 0));
	const args = request.args.slice();
	args[scriptIndex + 1] = `${OWNED_MARKER_WRITER_PRELUDE(delayMs)}\n${script}`;
	// The token rides as its own argv element: identity verification matches
	// this exact element, never a substring of the script.
	args.splice(scriptIndex + 2, 0, ownership.token);

	return {
		...request,
		args,
		env: { ...request.env, [OWNED_BODY_MARKER_ENV]: ownership.markerPath },
	};
}

export interface OwnedBodyOptions {
	markerPath: string;
	token: string;
	/** Delay the marker write (late-startup fixture); the body must live that long. */
	markerDelayMs?: number;
}

const ownedRuns: OwnedSupervisedRun[] = [];

/** Launch a supervised run and register it for `teardownOwnedSupervisors`. */
export function startOwnedSupervisedRun(options: {
	baseDir: string;
	request: SupervisorRequest;
	env?: NodeJS.ProcessEnv;
}): RegisteredSupervisedRun {
	const started = startSupervisedRun(options);

	const owned: RegisteredSupervisedRun = {
		runDir: started.runDir,
		supervisorPid: started.supervisorPid,
		leaseId: started.leaseId,
		supervisorLogPath: started.supervisorLogPath,
		bodyMarkerPath: options.request.env?.[OWNED_BODY_MARKER_ENV] ?? null,
	};

	ownedRuns.push(owned);

	return owned;
}

/**
 * Register a supervised run captured outside `startOwnedSupervisedRun`
 * (for example serialized through a short-lived launcher handoff) or a
 * fixture-built process group that teardown must own.
 */
export function registerOwnedRun(run: OwnedSupervisedRun): void {
	ownedRuns.push(run);
}

// ---------------------------------------------------------------------------
// Built-in liveness and identity probes (independent of the manifest module)
// ---------------------------------------------------------------------------

/** Liveness of a pid: `kill(pid, 0)` semantics; EPERM means it exists. */
export function isProcessAlive(pid: number): boolean {
	if (!Number.isInteger(pid) || pid <= 0) return false;

	try {
		process.kill(pid, 0);

		return true;
	} catch (error) {
		return error instanceof Error && "code" in error && error.code === "EPERM";
	}
}

/** Liveness of a process group: `kill(-pgid, 0)` semantics; EPERM means it exists. */
export function isProcessGroupAlive(pgid: number): boolean {
	if (!Number.isInteger(pgid) || pgid <= 0) return false;

	try {
		process.kill(-pgid, 0);

		return true;
	} catch (error) {
		return error instanceof Error && "code" in error && error.code === "EPERM";
	}
}

/**
 * One `ps` read of a pid's columns (procps and BSD `ps` both take
 * `-ww -o <col>= -p <pid>`), or null when the pid is gone or `ps` fails.
 * Linux and macOS take the same path: no `/proc` read.
 */
function psColumns(pid: number, columns: readonly string[]): string | null {
	if (!Number.isInteger(pid) || pid <= 0) return null;

	const result = spawnSync("ps", ["-ww", ...columns.flatMap((column) => ["-o", `${column}=`]), "-p", String(pid)], {
		encoding: "utf8",
	});

	if (result.status !== 0) return null;

	const output = result.stdout.trim();

	return output || null;
}

/**
 * The argv of a pid from `ps -o command=`, split at whitespace, or null when
 * it cannot be read. `ps` joins argv with spaces, so an element that holds
 * whitespace comes back as several: an exact comparison then fails, which
 * refuses ownership (never signals) rather than granting it. A zombie has no
 * argv (`ps` shows a placeholder such as `[node] <defunct>`): empty.
 */
function procArgv(pid: number): string[] | null {
	const columns = psColumns(pid, ["stat", "command"]);

	if (columns === null) return null;

	const [stat = "", ...argv] = columns.split(/\s+/);

	return stat.startsWith("Z") ? [] : argv;
}

export interface ProcStat {
	/** First letter of the `ps` state column (`Z` for a zombie). */
	state: string;
	/** Process group id; 0 when unreadable. */
	pgrp: number;
}

function readProcStat(pid: number): ProcStat | null {
	const columns = psColumns(pid, ["stat", "pgid"]);

	if (columns === null) return null;

	const [stat = "", pgid = ""] = columns.split(/\s+/);
	const pgrp = Number(pgid);

	return { state: stat.charAt(0), pgrp: Number.isInteger(pgrp) && pgrp > 0 ? pgrp : 0 };
}

/** True when the kernel holds the pid as a zombie (exited, not yet reaped). */
export function isZombieProcess(pid: number): boolean {
	return readProcStat(pid)?.state === "Z";
}

// ---------------------------------------------------------------------------
// Bounded polling over the repo's live-test poller
// ---------------------------------------------------------------------------

type PollStep<T> = () => T | undefined | Promise<T | undefined>;

interface PollOptions {
	timeoutMs: number;
	intervalMs: number;
}

// The poller is a scripts/ module without type declarations; the cache-busted
// dynamic import follows the existing pattern in test/live-test-guard.test.ts.
let pollUntil: <T>(step: PollStep<T>, options: PollOptions) => Promise<T | undefined>;

({ pollUntil } = await import(`../../scripts/live-test-poll.mjs?ts=${Date.now()}`));

/**
 * Poll until the step produces a value; throws when the budget runs out, so
 * test arrangements fail fast instead of proceeding on a missing precondition.
 */
export async function pollForFirst<T>(step: PollStep<T>, timeoutMs = MARKER_WAIT_MS): Promise<T> {
	const value = await pollUntil(step, { timeoutMs, intervalMs: 100 });

	if (value === undefined) throw new Error(`pollForFirst timed out after ${timeoutMs}ms`);

	return value;
}

/** Resolve true once the pid is definitively gone; false when the budget runs out. */
export async function waitForProcessExit(pid: number, timeoutMs = KILL_SETTLE_MS * 16): Promise<boolean> {
	return (await pollUntil(() => (isProcessAlive(pid) ? undefined : true), { timeoutMs, intervalMs: 100 })) ?? false;
}

/** Resolve true once the process group is definitively empty; false on timeout. */
export async function waitForProcessGroupExit(pgid: number, timeoutMs = KILL_SETTLE_MS * 16): Promise<boolean> {
	return (
		(await pollUntil(() => (isProcessGroupAlive(pgid) ? undefined : true), { timeoutMs, intervalMs: 100 })) ?? false
	);
}

/** Wait for the body to write its ownership marker; throws when it never does. */
export async function waitForOwnedBodyMarker(markerPath: string): Promise<OwnedBodyMarker> {
	const marker = await pollUntil(() => readOwnedBodyMarker(markerPath) ?? undefined, {
		timeoutMs: MARKER_WAIT_MS,
		intervalMs: POLL_INTERVAL_MS,
	});

	if (!marker) throw new Error(`owned body never wrote its marker at ${markerPath}`);

	return marker;
}

/** Read a body-written marker; null when absent, malformed, or mis-shaped. */
export function readOwnedBodyMarker(markerPath: string): OwnedBodyMarker | null {
	try {
		const value = parseJson(readFileSync(markerPath, "utf8"));

		if (!isJsonObject(value)) return null;

		const pid = readJsonNumber(value.pid);
		const token = readJsonString(value.token);

		if (pid === undefined || !Number.isInteger(pid) || token === undefined) return null;

		return { pid, token };
	} catch {
		return null;
	}
}

export interface OwnedBodyIdentity {
	/** First-party capture: the body's own marker. */
	marker: OwnedBodyMarker;
	/** Current `ps` state and group of the recorded leader; null once absent. */
	leaderStat: ProcStat | null;
	/** Current `ps` argv of the leader; null when the read is unavailable. */
	leaderArgv: string[] | null;
}

/**
 * Current-ownership decision for a captured body group. Teardown evaluates it
 * fresh at every gate: before the first signal and before every escalation.
 *
 * - A live leader must carry the token in readable argv. An AVAILABLE
 *   mismatching argv is never acceptable ownership.
 * - An unavailable ps read (no readable cmdline) falls back to the
 *   captured first-party marker: capture stays safe, cleanup is never a
 *   silent skip.
 * - An absent leader cannot mismatch: no live process leads the recorded
 *   numeric group, so it can only hold the captured group's remnants. A
 *   reused pid surfaces here as a live mismatching leader and is rejected.
 * - A zombie leader must still lead the captured group (pgrp check) for
 *   group termination to be ownership-backed.
 */
export interface OwnedBodyIdentityDecision {
	holds: boolean;
	/**
	 * True when this decision relied on the captured first-party marker
	 * because readable ps evidence was unavailable at this gate. Every
	 * fallback decision must surface the captured-marker warning — including
	 * decisions taken at the escalation gate, not only the initial one.
	 */
	usedCapturedMarkerFallback: boolean;
}

/**
 * Current-ownership decision for a captured body group. Teardown evaluates it
 * fresh at every gate: before the first signal and before every escalation.
 *
 * - Readable nonempty argv outranks stat: stat and argv are separate reads,
 *   so a failed or stale stat read must not override a readable cmdline. A
 *   readable nonempty argv without the token is always a mismatch, whatever
 *   an earlier stat read claimed about the leader's absence or zombie state.
 * - With empty or unreadable argv, a zombie leader owns only while it still
 *   leads the captured group (pgrp check).
 * - Otherwise the evidence is unavailable or undecidable and the decision
 *   falls back to the captured first-party marker (flagged via
 *   `usedCapturedMarkerFallback`): capture stays safe, cleanup is never a
 *   silent skip.
 */
export function decideOwnedBodyIdentity(identity: OwnedBodyIdentity): OwnedBodyIdentityDecision {
	const { marker, leaderStat, leaderArgv } = identity;

	if (leaderArgv !== null && leaderArgv.length > 0) {
		return { holds: leaderArgv.includes(marker.token), usedCapturedMarkerFallback: false };
	}

	if (leaderStat !== null && leaderStat.state === "Z") {
		return { holds: leaderStat.pgrp === marker.pid, usedCapturedMarkerFallback: false };
	}

	return { holds: true, usedCapturedMarkerFallback: true };
}

// ---------------------------------------------------------------------------
// Identity-verified termination
// ---------------------------------------------------------------------------

function signalPid(pid: number, signal: NodeJS.Signals): void {
	try {
		process.kill(pid, signal);
	} catch {
		// Already gone.
	}
}

function signalGroup(pgid: number, signal: NodeJS.Signals): void {
	try {
		process.kill(-pgid, signal);
	} catch {
		// Already gone.
	}
}

let cachedRuntimePrefix: string[] | null = null;

function supervisorRuntimePrefix(): string[] {
	if (!cachedRuntimePrefix) {
		const runtime = resolveSupervisorRuntime();
		cachedRuntimePrefix = [runtime.command, ...runtime.preArgs];
	}

	return cachedRuntimePrefix;
}

/**
 * Exact supervisor identity: the spawned command line, field for field. A
 * live process whose argv merely contains or prefixes the run dir is not this
 * supervisor and is never signalled.
 */
function matchesSupervisorArgv(argv: string[], run: OwnedSupervisedRun): boolean {
	const expected = [...supervisorRuntimePrefix(), getSupervisorMainPath(), run.runDir, run.leaseId];

	return argv.length === expected.length && expected.every((entry, index) => entry === argv[index]);
}

/** SIGTERM, wait, recheck ownership, then SIGKILL. Returns final pid liveness. */
async function terminateVerifiedPid(pid: number, isOwned: () => boolean): Promise<boolean> {
	signalPid(pid, "SIGTERM");

	const dead = await pollUntil(() => (isProcessAlive(pid) ? undefined : true), {
		timeoutMs: SUPERVISOR_TERM_GRACE_MS,
		intervalMs: POLL_INTERVAL_MS,
	});

	if (dead) return true;

	// Recheck identity before escalation: the pid may have exited (and even
	// been reused) during the grace wait.
	if (!isOwned() || !isProcessAlive(pid)) return !isProcessAlive(pid);

	signalPid(pid, "SIGKILL");

	return (
		(await pollUntil(() => (isProcessAlive(pid) ? undefined : true), {
			timeoutMs: KILL_SETTLE_MS,
			intervalMs: POLL_INTERVAL_MS,
		})) ?? false
	);
}

/** Recheck ownership, then SIGTERM, recheck again, then SIGKILL. */
async function terminateOwnedGroup(
	pgid: number,
	isOwned: () => boolean,
): Promise<{ groupDead: boolean; refused: boolean }> {
	// Identity (and any captured-marker fallback warning) is decided before
	// the first signal: a later refusal cannot undo an already-sent SIGTERM.
	if (!isOwned()) return { groupDead: false, refused: true };

	signalGroup(pgid, "SIGTERM");

	let groupDead =
		(await pollUntil(() => (isProcessGroupAlive(pgid) ? undefined : true), {
			timeoutMs: GROUP_TERM_GRACE_MS,
			intervalMs: POLL_INTERVAL_MS,
		})) ?? false;

	if (!groupDead && !isProcessGroupAlive(pgid)) groupDead = true;

	if (groupDead) return { groupDead: true, refused: false };

	// Recheck ownership before escalation: the leader may have exited (a
	// verified transition to absent) or the pid may have been reused by a
	// live mismatching leader (never escalate).
	if (!isOwned()) return { groupDead: false, refused: true };

	signalGroup(pgid, "SIGKILL");

	groupDead =
		(await pollUntil(() => (isProcessGroupAlive(pgid) ? undefined : true), {
			timeoutMs: KILL_SETTLE_MS,
			intervalMs: POLL_INTERVAL_MS,
		})) ?? false;

	return { groupDead, refused: false };
}

// ---------------------------------------------------------------------------
// Per-run teardown
// ---------------------------------------------------------------------------

async function teardownSupervisor(run: OwnedSupervisedRun, warnings: string[]): Promise<SupervisorTeardownOutcome> {
	const pid = run.supervisorPid;

	if (pid <= 0) return "not-captured";

	if (!isProcessAlive(pid)) return "already-dead";

	const identityHolds = () => {
		const argv = procArgv(pid);

		return argv !== null && matchesSupervisorArgv(argv, run);
	};

	if (!identityHolds()) {
		warnings.push(
			`supervisor pid ${pid} for ${run.runDir} is live but its argv does not exactly match the registered supervisor; not signalled`,
		);

		return "identity-mismatch";
	}

	const dead = await terminateVerifiedPid(pid, identityHolds);

	if (!dead) {
		warnings.push(`supervisor pid ${pid} for ${run.runDir} survived SIGKILL escalation`);

		return "survived-kill";
	}

	return "terminated";
}

async function teardownBody(run: OwnedSupervisedRun, warnings: string[]): Promise<BodyTeardownOutcome> {
	const markerPath = run.bodyMarkerPath;

	if (!markerPath) return "not-owned";

	let marker = readOwnedBodyMarker(markerPath);

	if (!marker) {
		// Late-marker handoff: the body may still be starting (a broken
		// supervisor can die before the body writes anything). Bound the wait;
		// never report the run clean while its ownership capture is missing.
		marker =
			(await pollUntil(() => readOwnedBodyMarker(markerPath) ?? undefined, {
				timeoutMs: LATE_MARKER_WAIT_MS,
				intervalMs: POLL_INTERVAL_MS,
			})) ?? null;
	}

	if (!marker) return "no-marker";

	const pgid = marker.pid; // bodies spawn detached: the leader pid is the group id

	// Fresh reads at every gate, fed through the one ownership decision: a
	// live leader must match its token, an absent or validated-zombie leader
	// cannot mismatch, and an unavailable ps read falls back to the
	// captured marker. Every fallback decision — at the initial gate or at an
	// escalation gate — records the captured-marker warning.
	const currentDecision = (): OwnedBodyIdentityDecision =>
		decideOwnedBodyIdentity({
			marker,
			leaderStat: readProcStat(pgid),
			leaderArgv: procArgv(pgid),
		});

	const gatedByDecision = (): boolean => {
		const decision = currentDecision();

		if (decision.usedCapturedMarkerFallback) {
			warnings.push(`body identity for ${run.runDir} verified from the captured marker; ps evidence unavailable`);
		}

		return decision.holds;
	};

	if (!isProcessAlive(pgid)) {
		// The leader fully exited (reaped): no process entry, no argv to check.
		// The group identity comes from the captured marker; terminate the
		// group the leader owned, gated by the same decision as the live path
		// (a reused leader pid would surface as a live mismatch and refuse
		// escalation).
		if (!isProcessGroupAlive(pgid)) return "already-dead";

		const settled = await terminateOwnedGroup(pgid, gatedByDecision);

		if (settled.refused) {
			warnings.push(
				`owned group ${pgid} for ${run.runDir} no longer passes the captured ownership check; escalation refused`,
			);

			return "unverified-identity";
		}

		if (!settled.groupDead) {
			warnings.push(`owned group ${pgid} for ${run.runDir} still has members after SIGKILL escalation`);

			return "survived-kill";
		}

		return "leaderless-group-terminated";
	}

	if (isZombieProcess(pgid)) {
		// An exited-but-unreaped leader has no argv to verify. Terminate its
		// group only while the kernel shows it still leads that group; a live
		// mismatching identity is always rejected. The zombie itself is reaped
		// by whoever holds it, not by signals.
		const stat = readProcStat(pgid);

		if (!stat || stat.state !== "Z" || stat.pgrp !== pgid) {
			warnings.push(`zombie body pid ${pgid} for ${run.runDir} no longer leads its recorded group; not signalled`);

			return "unverified-identity";
		}

		const settled = await terminateOwnedGroup(pgid, gatedByDecision);

		if (settled.refused) {
			warnings.push(`owned group ${pgid} for ${run.runDir} failed the ownership recheck; escalation refused`);

			return "unverified-identity";
		}

		if (!settled.groupDead) {
			// Expected while a holder still pins the zombie leader: the live
			// members are down; the holder must release the zombie for the
			// group to empty.
			warnings.push(`owned group ${pgid} for ${run.runDir} retains its held zombie leader after termination`);
		}

		return "zombie-group-terminated";
	}

	const argv = procArgv(pgid);

	if (argv !== null && !argv.includes(marker.token)) {
		warnings.push(`live body pid ${pgid} for ${run.runDir} does not carry its ownership token in argv; not signalled`);

		return "argv-mismatch";
	}

	if (argv === null) {
		// Unavailable ps reads fall back to the captured first-party marker:
		// capture stays safe, cleanup is never a silent skip.
		warnings.push(`body identity for ${run.runDir} verified from the captured marker; ps argv unavailable`);
	}

	if (!isProcessGroupAlive(pgid)) return "already-dead";

	const settled = await terminateOwnedGroup(pgid, gatedByDecision);

	if (settled.refused) {
		warnings.push(`owned group ${pgid} for ${run.runDir} failed the ownership recheck before escalation; not killed`);

		return "unverified-identity";
	}

	if (!settled.groupDead) {
		warnings.push(`owned group ${pgid} for ${run.runDir} still has members after SIGKILL escalation`);

		return "survived-kill";
	}

	return "terminated";
}

interface SettledOwnedRun {
	record: OwnedTeardownRecord;
	pending: PendingOwnedBody | null;
}

async function teardownOwnedRun(run: OwnedSupervisedRun): Promise<SettledOwnedRun> {
	const warnings: string[] = [];
	const supervisorOutcome = await teardownSupervisor(run, warnings);
	const bodyOutcome = await teardownBody(run, warnings);

	const pending: PendingOwnedBody | null =
		bodyOutcome === "no-marker" && run.bodyMarkerPath ? { runDir: run.runDir, markerPath: run.bodyMarkerPath } : null;

	return {
		record: { runDir: run.runDir, supervisorPid: run.supervisorPid, supervisorOutcome, bodyOutcome, warnings },
		pending,
	};
}

/**
 * Reap every registered run. Independent runs settle in parallel; each run's
 * supervisor step and body step are identity-verified against first-party
 * evidence only. Bodies whose marker never arrives are returned as pending
 * records with an explicit warning: cleanup is never silently declared clean.
 */
export async function teardownOwnedSupervisors(): Promise<OwnedTeardownResult> {
	const runs = ownedRuns.splice(0, ownedRuns.length);
	const settled = await Promise.all(runs.map((run) => teardownOwnedRun(run)));
	const records: OwnedTeardownRecord[] = [];
	const pending: PendingOwnedBody[] = [];

	for (const entry of settled) {
		records.push(entry.record);

		if (entry.pending) pending.push(entry.pending);
	}

	if (pending.length > 0) {
		const markers = pending.map((entry) => entry.markerPath).join(", ");
		console.warn(
			`[supervisor-teardown] cleanup incomplete: ${pending.length} owned body marker(s) never arrived (${markers}); ` +
				"the matching runs are retained in the teardown result instead of being declared clean",
		);
	}

	return { records, pending };
}
