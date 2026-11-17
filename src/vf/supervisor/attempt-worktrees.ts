import { setTimeout as sleep } from "node:timers/promises";
import { readOwnProcessGroup } from "../../runtime/process-group-liveness.ts";
import { adoptClaim } from "../../worktree/claim-handover.ts";
import { ChildWorktreeError } from "../../worktree/errors.ts";
import { git, stripFinalNewline } from "../../worktree/git.ts";
import { renderHandoff } from "../../worktree/handoff.ts";
import { isProcessProvenGone, type ProcessIdentity } from "../../worktree/liveness.ts";
import { pathExists } from "../../worktree/record-files.ts";
import { readBranchTip } from "../../worktree/git.ts";
import { captureRecordedWorktree } from "../../worktree/recorded-capture.ts";
import { acquireClaim, type Claim, type Claimant, readRecord } from "../../worktree/record.ts";
import type { VerifiedAttemptCapture, VerifiedRunHandoff, VerifiedRunLaunchSnapshot } from "../run/attempt-types.ts";
import type { VerifiedCandidateRuntime, VerifiedCandidateSpec, VerifiedRunManifest } from "../run/types.ts";

/**
 * The supervisor's half of LLM-as-a-Verifier attempts on child worktrees:
 * it owns every attempt's claim for the run's duration,
 * captures each attempt on its attempt branch once the attempt is proven
 * stopped (the folder stays), and, only when the run is final, captures again
 * with removal and renders the winner's handoff. It never deletes a branch
 * and never deletes anything recursively; `src/worktree/` decides what is
 * saved and what may go.
 */

/** How often the supervisor looks again at a claim that a live holder keeps (the parent before its hand-over, a sweep). */
const CLAIM_POLL_MS = 100;

/** How often the stop of a settled attempt is checked again before its capture. */
const STOP_POLL_MS = 200;

/** The claimant a run's supervisor appears as in its attempts' claims. */
export function supervisorClaimant(runId: string, pid: number, pgid: number): Claimant {
	return { pid, pgid, sessionId: `vf-supervisor-${runId}` };
}

/** The launch snapshot of a version-4 run; the supervisor drives no other run. */
export function requireLaunchSnapshot(manifest: VerifiedRunManifest): VerifiedRunLaunchSnapshot {
	const snapshot = manifest.request.launchSnapshot;

	if (snapshot === undefined) {
		throw new Error(`run ${manifest.runId} (version ${manifest.version}) records no launch snapshot`);
	}

	return snapshot;
}

function requireRecordsFolder(manifest: VerifiedRunManifest, spec: VerifiedCandidateSpec): string {
	if (spec.recordsFolder === undefined) {
		throw new Error(`run ${manifest.runId} records no records folder for attempt w${spec.index}`);
	}

	return spec.recordsFolder;
}

/** Adopt the claim the parent handed over, or take a free or stale one; wait while a live holder keeps it. */
async function ownClaim(folder: string, me: Claimant, deadline: number): Promise<Claim> {
	for (;;) {
		// Sequential by nature: each round acts on what the previous one saw.
		// oxlint-disable-next-line no-await-in-loop
		const adopted = await adoptClaim(folder, me);

		if (adopted) return adopted;

		try {
			// oxlint-disable-next-line no-await-in-loop
			return await acquireClaim(folder, me);
		} catch (error) {
			const held = error instanceof ChildWorktreeError && error.code === "claim-held";

			if (!held || Date.now() > deadline) throw error;
		}

		// oxlint-disable-next-line no-await-in-loop
		await sleep(CLAIM_POLL_MS);
	}
}

/**
 * Own every attempt's claim for the rest of the run: the one the launching
 * parent handed over, or, for a replacement or a verification retry, a claim
 * that is free or whose holder is proven gone. Each owned claim is put in
 * `claims` as soon as it is owned, so the caller can release them after a
 * failure. Fails when a live holder keeps a claim past `timeoutMs`.
 */
export async function ownAttemptClaims(
	manifest: VerifiedRunManifest,
	claims: Map<number, Claim>,
	timeoutMs: number,
): Promise<void> {
	const me = supervisorClaimant(manifest.runId, process.pid, await readOwnProcessGroup());
	const deadline = Date.now() + timeoutMs;

	for (const spec of manifest.request.candidates) {
		if (claims.has(spec.index)) continue;

		// Sequential on purpose: one claim at a time, in attempt order.
		// oxlint-disable-next-line no-await-in-loop
		claims.set(spec.index, await ownClaim(requireRecordsFolder(manifest, spec), me, deadline));
	}
}

/** Give up every owned claim; returns the failures, one message each. The sweep handles what stays. */
export async function releaseAttemptClaims(claims: Map<number, Claim>): Promise<string[]> {
	const failures: string[] = [];

	for (const [index, claim] of claims) {
		try {
			// oxlint-disable-next-line no-await-in-loop -- one folder at a time keeps the failure list ordered.
			await claim.release();
		} catch (error) {
			failures.push(`attempt w${index}: ${error instanceof Error ? error.message : String(error)}`);
		}
	}

	claims.clear();

	return failures;
}

/** The process the supervisor recorded for an attempt; attempts are spawned detached, so each leads its own group. */
function runtimeIdentity(runtime: VerifiedCandidateRuntime): ProcessIdentity | null {
	return runtime.pgid > 0 ? { pid: runtime.pid ?? runtime.pgid, pgid: runtime.pgid } : null;
}

/** What the run record proves about whether an attempt's process was ever started. */
export type AttemptLaunch =
	/** The record lists its launch intents and not this attempt: no process was ever started for it. */
	| { kind: "never-started" }
	/** A process may have started, but the record holds no identity for it. */
	| { kind: "unknown" }
	/** The supervisor recorded the process it spawned. */
	| { kind: "spawned"; identity: ProcessIdentity };

/**
 * Classify attempt `index` from its run record. The supervisor writes an
 * attempt's launch intent before it spawns it and the PID and process group
 * right after, so a missing runtime entry proves nothing by itself: only an
 * intent list that leaves the attempt out proves it never started.
 */
export function attemptLaunch(manifest: VerifiedRunManifest, index: number): AttemptLaunch {
	const runtime = manifest.candidates.find((candidate) => candidate.index === index);

	if (runtime !== undefined) {
		const identity = runtimeIdentity(runtime);

		return identity === null ? { kind: "unknown" } : { kind: "spawned", identity };
	}

	if (manifest.launchIntents !== undefined && !manifest.launchIntents.includes(index)) return { kind: "never-started" };

	return { kind: "unknown" };
}

/**
 * Settle every attempt of the run that has no recorded process and that the
 * record does not prove never started (`attemptLaunch` is `unknown`): a
 * predecessor recorded its launch intent but no PID, or the record has no
 * intent list at all. Such an attempt may be running with no identity on
 * record, so it is never spawned again, never captured, and never a
 * candidate, and its folder stays. Returns how many attempts it settled.
 */
export function settleUnknownLaunches(manifest: VerifiedRunManifest): number {
	const unknown = manifest.request.candidates
		.map((spec) => spec.index)
		.filter(
			(index) =>
				!manifest.candidates.some((candidate) => candidate.index === index) &&
				attemptLaunch(manifest, index).kind === "unknown",
		);

	for (const index of unknown) {
		const reason = `attempt w${index} has no recorded process and the run record does not prove it never started, so whether its process started is unknown; it is not spawned again, it was not captured, and its folder stays`;

		manifest.candidates.push({
			index,
			pid: null,
			pgid: 0,
			startedAt: new Date().toISOString(),
			exitCode: null,
			exitSignal: null,
			settled: true,
			error: reason,
			captureError: reason,
		});
	}

	return unknown.length;
}

/** Proof of stop: the attempt process the supervisor spawned and its whole group are gone. Without an identity, nothing is proven. */
function isAttemptStopped(runtime: VerifiedCandidateRuntime): Promise<boolean> {
	const identity = runtimeIdentity(runtime);

	return identity === null ? Promise.resolve(false) : isProcessProvenGone(identity);
}

function specFor(manifest: VerifiedRunManifest, index: number): VerifiedCandidateSpec {
	const spec = manifest.request.candidates.find((candidate) => candidate.index === index);

	if (spec === undefined) throw new Error(`run ${manifest.runId} has no attempt w${index}`);

	return spec;
}

async function treeOf(commonDir: string, commit: string): Promise<string> {
	return stripFinalNewline(await git(commonDir, ["rev-parse", "--verify", `${commit}^{tree}`]));
}

/** Capture one stopped attempt onto its branch and keep its folder; record the capture or why there is none. */
async function captureStoppedAttempt(manifest: VerifiedRunManifest, runtime: VerifiedCandidateRuntime): Promise<void> {
	const snapshot = requireLaunchSnapshot(manifest);
	const spec = specFor(manifest, runtime.index);
	const folder = requireRecordsFolder(manifest, spec);

	try {
		const record = await readRecord(folder);
		const attempt = { runId: manifest.runId, index: spec.index, branch: spec.internalBranch };

		const outcome = await captureRecordedWorktree({
			commonDir: snapshot.commonDir,
			folder,
			record,
			attempt,
			keepFolder: true,
		});

		if (outcome.kind === "rescued") {
			// The final outcome and the footer name this rescue; the folder is never captured again.
			runtime.captureError = outcome.reason;
			runtime.rescue = { branch: outcome.rescueBranch, commit: outcome.rescueCommit };

			return;
		}

		// Only a capture the attempt branch now points at counts: a kept capture can also be one only in the folder.
		const tip = await readBranchTip(snapshot.commonDir, spec.internalBranch);

		if (tip === null || tip !== outcome.captureCommit) {
			runtime.captureError =
				outcome.kind === "kept"
					? outcome.reason
					: `the attempt branch ${spec.internalBranch} does not hold the capture`;

			return;
		}

		const tree = await treeOf(snapshot.commonDir, tip);
		const changed = tree !== (await treeOf(snapshot.commonDir, snapshot.commit));

		runtime.capture = { commit: tip, tree, changed };
	} catch (error) {
		runtime.captureError = `capturing attempt w${spec.index} failed: ${error instanceof Error ? error.message : String(error)}`;
	}
}

/**
 * Capture every settled attempt once it is proven stopped, on
 * its attempt branch, keeping its folder: failed attempts too. An attempt
 * that is not proven stopped by `timeoutMs` gets no capture and keeps its
 * folder; it can never be a verifier candidate.
 */
export async function captureStoppedAttempts(manifest: VerifiedRunManifest, timeoutMs: number): Promise<void> {
	const deadline = Date.now() + timeoutMs;

	const pending = () =>
		manifest.candidates.filter((runtime) => runtime.settled && !runtime.capture && runtime.captureError === undefined);

	for (;;) {
		for (const runtime of pending()) {
			// Sequential on purpose: one Git capture at a time in the shared repository.
			// oxlint-disable-next-line no-await-in-loop
			if (await isAttemptStopped(runtime)) await captureStoppedAttempt(manifest, runtime);
		}

		if (pending().length === 0 || Date.now() > deadline) break;

		// oxlint-disable-next-line no-await-in-loop
		await sleep(STOP_POLL_MS);
	}

	for (const runtime of pending()) {
		runtime.captureError = `attempt w${runtime.index} is not proven stopped (PID ${runtime.pid ?? runtime.pgid}, process group ${runtime.pgid}), so it was not captured and its folder stays`;
	}
}

type AttemptBase = Pick<VerifiedAttemptCapture, "index" | "branch" | "worktree">;

function kept(base: AttemptBase, captureCommit: string | null, reason: string): VerifiedAttemptCapture {
	return { ...base, outcome: "kept", captureCommit, rescueBranch: null, reason };
}

/** The final capture of one attempt: with removal, once the attempt is proven stopped; anything unproven stays. */
async function finalizeAttempt(
	manifest: VerifiedRunManifest,
	spec: VerifiedCandidateSpec,
	held: boolean,
): Promise<VerifiedAttemptCapture> {
	const snapshot = requireLaunchSnapshot(manifest);
	const base: AttemptBase = { index: spec.index, branch: spec.internalBranch, worktree: spec.worktree };

	if (!held) return kept(base, null, "this supervisor does not hold the attempt's claim, so it did not touch it");

	try {
		const folder = requireRecordsFolder(manifest, spec);
		const record = await readRecord(folder);

		if (!(await pathExists(record.worktreePath))) {
			const reason =
				record.state === "captured" ? null : "the folder was already gone; the branch holds the last capture";

			return { ...base, outcome: "removed", captureCommit: record.lastCaptureCommit, rescueBranch: null, reason };
		}

		const tip = await readBranchTip(snapshot.commonDir, spec.internalBranch);
		const rescue = manifest.candidates.find((candidate) => candidate.index === spec.index)?.rescue;

		// A rescued attempt keeps its folder; capturing it again would only make another rescue branch.
		if (rescue !== undefined) {
			return {
				...base,
				outcome: "rescued",
				captureCommit: rescue.commit,
				rescueBranch: rescue.branch,
				reason: `the attempt was saved on the rescue branch ${rescue.branch} when it stopped, so its folder stays`,
			};
		}

		if (record.state === "captured")
			return kept(base, tip ?? null, "the attempt was saved on a rescue branch when it stopped, so its folder stays");

		const launch = attemptLaunch(manifest, spec.index);

		if (launch.kind === "unknown") {
			return kept(
				base,
				tip ?? null,
				"no process identity was recorded for the attempt and the run record does not prove it never started, so it may still be running; nothing was captured",
			);
		}

		// An attempt that never started ran nothing: no process can be in its folder.
		if (launch.kind === "spawned" && !(await isProcessProvenGone(launch.identity))) {
			return kept(
				base,
				tip ?? null,
				`the attempt process (PID ${launch.identity.pid}, process group ${launch.identity.pgid}) is not proven stopped`,
			);
		}

		const attempt = { runId: manifest.runId, index: spec.index, branch: spec.internalBranch };
		const outcome = await captureRecordedWorktree({ commonDir: snapshot.commonDir, folder, record, attempt });

		if (outcome.kind === "removed")
			return { ...base, outcome: "removed", captureCommit: outcome.captureCommit, rescueBranch: null, reason: null };

		if (outcome.kind === "rescued") {
			return {
				...base,
				outcome: "rescued",
				captureCommit: outcome.rescueCommit,
				rescueBranch: outcome.rescueBranch,
				reason: outcome.reason,
			};
		}

		return kept(base, await readBranchTip(snapshot.commonDir, spec.internalBranch), outcome.reason);
	} catch (error) {
		return kept(base, null, `the final capture failed: ${error instanceof Error ? error.message : String(error)}`);
	}
}

/**
 * The handoff block for the winner's branch: from the launch snapshot to
 * the branch's tip. The stop capture already moved the branch there, and the
 * final capture of a stopped attempt finds the same tree and moves nothing,
 * so the block can be rendered before any folder is removed.
 */
export async function winnerHandoff(manifest: VerifiedRunManifest, winnerIndex: number): Promise<VerifiedRunHandoff> {
	const snapshot = requireLaunchSnapshot(manifest);
	const branch = specFor(manifest, winnerIndex).internalBranch;
	const captureCommit = await readBranchTip(snapshot.commonDir, branch);

	if (captureCommit === null) throw new Error(`the winner's branch ${branch} does not exist`);

	const handoff = await renderHandoff({
		parentRoot: manifest.request.sourceRepo,
		branch,
		snapshotCommit: snapshot.commit,
		captureCommit,
		previousCaptureCommit: null,
		rescue: null,
		priorHandoffWithChanges: false,
	});

	return { branch, snapshotCommit: snapshot.commit, captureCommit, text: handoff.text, hasChanges: handoff.hasChanges };
}

/**
 * Finish the attempts of a run whose final outcome is recorded
 * (`isVerifiedRunFinal`): capture each one with removal (folders whose content
 * is not fully saved stay, and the capture module decides that). Every branch
 * stays. Idempotent: an attempt whose folder an earlier call removed is
 * reported as removed again, so a replacement supervisor can finish an
 * interrupted cleanup. The caller releases the claims after recording the result.
 */
export async function finalizeAttempts(
	manifest: VerifiedRunManifest,
	claims: ReadonlyMap<number, Claim>,
): Promise<VerifiedAttemptCapture[]> {
	const attempts: VerifiedAttemptCapture[] = [];

	for (const spec of manifest.request.candidates) {
		// Sequential on purpose: one Git capture and removal at a time in the shared repository.
		// oxlint-disable-next-line no-await-in-loop
		attempts.push(await finalizeAttempt(manifest, spec, claims.has(spec.index)));
	}

	return attempts;
}
