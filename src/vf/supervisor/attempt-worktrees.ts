import { setTimeout as sleep } from "node:timers/promises";
import { readOwnProcessGroup } from "../../process/process-table.ts";
import { adoptClaim, acquireClaim, type Claim, type Claimant } from "../../worktree/claim.ts";
import { readRecord } from "../../worktree/record.ts";
import { pathExists } from "../../worktree/record-files.ts";
import { ChildWorktreeError } from "../../worktree/errors.ts";
import { git, readBranchTip, stripFinalNewline } from "../../worktree/git.ts";
import { renderHandoff } from "../../worktree/handoff.ts";
import { isProcessProvenGone, type ProcessIdentity } from "../../worktree/liveness.ts";
import { captureRecordedWorktree } from "../../worktree/recorded-capture.ts";
import type {
	VerifiedAttemptCapture,
	VerifiedCandidateRuntime,
	VerifiedCandidateSpec,
	VerifiedRunHandoff,
	VerifiedRunManifest,
} from "../run/types.ts";

const CLAIM_POLL_MS = 100;

const STOP_POLL_MS = 200;

export function supervisorClaimant(runId: string, pid: number, pgid: number) {
	return { pid, pgid, sessionId: `vf-supervisor-${runId}` } satisfies Claimant;
}

export function requireLaunchSnapshot(manifest: VerifiedRunManifest) {
	const snapshot = manifest.request.launchSnapshot;

	if (snapshot === undefined) {
		throw new Error(`run ${manifest.runId} (version ${manifest.version}) records no launch snapshot`);
	}

	return snapshot;
}

function requireRecordsFolder(manifest: VerifiedRunManifest, spec: VerifiedCandidateSpec) {
	if (spec.recordsFolder === undefined) {
		throw new Error(`run ${manifest.runId} records no records folder for attempt w${spec.index}`);
	}

	return spec.recordsFolder;
}

async function ownClaim(folder: string, me: Claimant, deadline: number) {
	for (;;) {
		// oxlint-disable-next-line no-await-in-loop -- sequential: each round acts on what the previous one saw.
		const adopted = await adoptClaim(folder, me);

		if (adopted) return adopted;

		try {
			// oxlint-disable-next-line no-await-in-loop -- sequential: each round acts on what the previous one saw.
			return await acquireClaim(folder, me);
		} catch (error) {
			const held = error instanceof ChildWorktreeError && error.code === "claim-held";

			if (!held || Date.now() > deadline) throw error;
		}

		// oxlint-disable-next-line no-await-in-loop -- sequential: each round acts on what the previous one saw.
		await sleep(CLAIM_POLL_MS);
	}
}

export async function ownAttemptClaims(manifest: VerifiedRunManifest, claims: Map<number, Claim>, timeoutMs: number) {
	const me = supervisorClaimant(manifest.runId, process.pid, await readOwnProcessGroup());
	const deadline = Date.now() + timeoutMs;

	for (const spec of manifest.request.candidates) {
		if (claims.has(spec.index)) continue;

		// oxlint-disable-next-line no-await-in-loop -- sequential: one claim at a time, in attempt order.
		claims.set(spec.index, await ownClaim(requireRecordsFolder(manifest, spec), me, deadline));
	}
}

export async function releaseAttemptClaims(claims: Map<number, Claim>) {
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

export function attemptRuntime(manifest: VerifiedRunManifest, index: number) {
	return manifest.candidates.find((candidate) => candidate.index === index);
}

function runtimeIdentity(runtime: VerifiedCandidateRuntime) {
	return runtime.pgid > 0 ? { pid: runtime.pid ?? runtime.pgid, pgid: runtime.pgid } : null;
}

type AttemptLaunch = { kind: "never-started" } | { kind: "unknown" } | { kind: "spawned"; identity: ProcessIdentity };

export function attemptLaunch(manifest: VerifiedRunManifest, index: number) {
	const runtime = attemptRuntime(manifest, index);

	if (runtime !== undefined) {
		const identity = runtimeIdentity(runtime);

		return (identity === null ? { kind: "unknown" } : { kind: "spawned", identity }) satisfies AttemptLaunch;
	}

	if (manifest.launchIntents !== undefined && !manifest.launchIntents.includes(index))
		return { kind: "never-started" } satisfies AttemptLaunch;

	return { kind: "unknown" } satisfies AttemptLaunch;
}

export function settleUnknownLaunches(manifest: VerifiedRunManifest) {
	const unknown = manifest.request.candidates
		.map((spec) => spec.index)
		.filter(
			(index) => attemptRuntime(manifest, index) === undefined && attemptLaunch(manifest, index).kind === "unknown",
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

function isAttemptStopped(runtime: VerifiedCandidateRuntime) {
	const identity = runtimeIdentity(runtime);

	return identity === null ? Promise.resolve(false) : isProcessProvenGone(identity);
}

function specFor(manifest: VerifiedRunManifest, index: number) {
	const spec = manifest.request.candidates.find((candidate) => candidate.index === index);

	if (spec === undefined) throw new Error(`run ${manifest.runId} has no attempt w${index}`);

	return spec;
}

function attemptOf(manifest: VerifiedRunManifest, spec: VerifiedCandidateSpec) {
	return { runId: manifest.runId, index: spec.index, branch: spec.internalBranch };
}

async function treeOf(commonDir: string, commit: string) {
	return stripFinalNewline(await git(commonDir, ["rev-parse", "--verify", `${commit}^{tree}`]));
}

async function captureStoppedAttempt(manifest: VerifiedRunManifest, runtime: VerifiedCandidateRuntime) {
	const snapshot = requireLaunchSnapshot(manifest);
	const spec = specFor(manifest, runtime.index);
	const folder = requireRecordsFolder(manifest, spec);

	try {
		const record = await readRecord(folder);

		const outcome = await captureRecordedWorktree({
			commonDir: snapshot.commonDir,
			folder,
			record,
			attempt: attemptOf(manifest, spec),
			keepFolder: true,
		});

		if (outcome.kind === "rescued") {
			runtime.captureError = outcome.reason;
			runtime.rescue = { branch: outcome.rescueBranch, commit: outcome.rescueCommit };

			return;
		}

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

export async function captureStoppedAttempts(manifest: VerifiedRunManifest, timeoutMs: number) {
	const deadline = Date.now() + timeoutMs;

	const pending = () =>
		manifest.candidates.filter((runtime) => runtime.settled && !runtime.capture && runtime.captureError === undefined);

	for (;;) {
		for (const runtime of pending()) {
			// oxlint-disable-next-line no-await-in-loop -- sequential: one Git capture at a time in the shared repository.
			if (await isAttemptStopped(runtime)) await captureStoppedAttempt(manifest, runtime);
		}

		if (pending().length === 0 || Date.now() > deadline) break;

		// oxlint-disable-next-line no-await-in-loop -- poll: each look follows the previous captures.
		await sleep(STOP_POLL_MS);
	}

	for (const runtime of pending()) {
		runtime.captureError = `attempt w${runtime.index} is not proven stopped (PID ${runtime.pid ?? runtime.pgid}, process group ${runtime.pgid}), so it was not captured and its folder stays`;
	}
}

type AttemptBase = Pick<VerifiedAttemptCapture, "index" | "branch" | "worktree">;

function kept(base: AttemptBase, captureCommit: string | null, reason: string) {
	return { ...base, outcome: "kept", captureCommit, rescueBranch: null, reason } satisfies VerifiedAttemptCapture;
}

async function finalizeAttempt(manifest: VerifiedRunManifest, spec: VerifiedCandidateSpec, held: boolean) {
	const snapshot = requireLaunchSnapshot(manifest);
	const base: AttemptBase = { index: spec.index, branch: spec.internalBranch, worktree: spec.worktree };

	if (!held) return kept(base, null, "this supervisor does not hold the attempt's claim, so it did not touch it");

	try {
		const folder = requireRecordsFolder(manifest, spec);
		const record = await readRecord(folder);

		if (!(await pathExists(record.worktreePath))) {
			const reason =
				record.state === "captured" ? null : "the folder was already gone; the branch holds the last capture";

			return {
				...base,
				outcome: "removed",
				captureCommit: record.lastCaptureCommit,
				rescueBranch: null,
				reason,
			} satisfies VerifiedAttemptCapture;
		}

		const tip = await readBranchTip(snapshot.commonDir, spec.internalBranch);
		const rescue = attemptRuntime(manifest, spec.index)?.rescue;

		if (rescue !== undefined) {
			return {
				...base,
				outcome: "rescued",
				captureCommit: rescue.commit,
				rescueBranch: rescue.branch,
				reason: `the attempt was saved on the rescue branch ${rescue.branch} when it stopped, so its folder stays`,
			} satisfies VerifiedAttemptCapture;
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

		if (launch.kind === "spawned" && !(await isProcessProvenGone(launch.identity))) {
			return kept(
				base,
				tip ?? null,
				`the attempt process (PID ${launch.identity.pid}, process group ${launch.identity.pgid}) is not proven stopped`,
			);
		}

		const outcome = await captureRecordedWorktree({
			commonDir: snapshot.commonDir,
			folder,
			record,
			attempt: attemptOf(manifest, spec),
		});

		if (outcome.kind === "removed")
			return {
				...base,
				outcome: "removed",
				captureCommit: outcome.captureCommit,
				rescueBranch: null,
				reason: null,
			} satisfies VerifiedAttemptCapture;

		if (outcome.kind === "rescued") {
			return {
				...base,
				outcome: "rescued",
				captureCommit: outcome.rescueCommit,
				rescueBranch: outcome.rescueBranch,
				reason: outcome.reason,
			} satisfies VerifiedAttemptCapture;
		}

		return kept(base, await readBranchTip(snapshot.commonDir, spec.internalBranch), outcome.reason);
	} catch (error) {
		return kept(base, null, `the final capture failed: ${error instanceof Error ? error.message : String(error)}`);
	}
}

export async function winnerHandoff(manifest: VerifiedRunManifest, winnerIndex: number) {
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

	return {
		branch,
		snapshotCommit: snapshot.commit,
		captureCommit,
		text: handoff.text,
		hasChanges: handoff.hasChanges,
	} satisfies VerifiedRunHandoff;
}

export async function finalizeAttempts(manifest: VerifiedRunManifest, claims: ReadonlyMap<number, Claim>) {
	const attempts: VerifiedAttemptCapture[] = [];

	for (const spec of manifest.request.candidates) {
		// oxlint-disable-next-line no-await-in-loop -- sequential: one Git capture and removal at a time in the shared repository.
		attempts.push(await finalizeAttempt(manifest, spec, claims.has(spec.index)));
	}

	return attempts;
}
