import { spawn } from "node:child_process";
import { existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { after, describe, it } from "node:test";
import { readOwnProcessGroup } from "../../src/runtime/process-group-liveness.ts";
import { discardAttemptWorktrees } from "../../src/vf/run/attempt-provision.ts";
import { attachVerifiedRun, isVerifiedRunOrphaned } from "../../src/vf/run/client.ts";
import { handOverClaim } from "../../src/worktree/claim-handover.ts";
import { verifiedRunToSubagentResult } from "../../src/vf/run/launch-delivery.ts";
import { isFinalCleanupPending } from "../../src/vf/run/run-finality.ts";
import { writeVerifiedRunManifest, type VerifiedRunManifest } from "../../src/vf/run/types.ts";
import {
	attemptLaunch,
	captureStoppedAttempts,
	finalizeAttempts,
	ownAttemptClaims,
	releaseAttemptClaims,
	settleUnknownLaunches,
	supervisorClaimant,
	winnerHandoff,
} from "../../src/vf/supervisor/attempt-worktrees.ts";
import {
	collapseDuplicates,
	selectWinner,
	settleCandidates,
	SettleAbort,
} from "../../src/vf/supervisor/verified-settle.ts";
import { readRecord } from "../../src/worktree/record.ts";
import { gitLine, gitOut, isolateGitForSuite } from "../support/git-repository.ts";
import { assert, join } from "../support/index.ts";
import {
	adoptFixtureGroup,
	killFixtureGroups,
	reapedIdentity,
	startSleeperGroup,
} from "../support/process-fixtures.ts";
import { provisionAttemptRun, settledRuntime } from "../support/attempt-runs.ts";

/**
 * The supervisor's attempt cleanup on real Git worktrees, without a
 * supervisor process (plan decision 16): what the run record proves about an
 * attempt's process decides whether its folder may go (never started,
 * unknown, or a recorded identity proven stopped); a rescue made when an
 * attempt stopped reaches the final outcome and the footer; the cleanup is
 * idempotent, so a replacement can finish it.
 */

const fixtureDirs: string[] = [];

after(() => {
	killFixtureGroups();

	for (const dir of fixtureDirs) rmSync(dir, { recursive: true, force: true });
});

async function run(runId: string, count: number) {
	const fixture = await provisionAttemptRun(runId, count);
	fixtureDirs.push(fixture.outer);

	return fixture;
}

/** A failed, final outcome (not retryable), as the supervisor records it before the cleanup. */
function finalFailure(manifest: VerifiedRunManifest): void {
	manifest.state = "failed";
	manifest.result = {
		ok: false,
		selection: null,
		apply: null,
		failure: { code: "insufficient-distinct-candidates", message: "fewer than two distinct attempts" },
		artifacts: { traces: [], report: "winner-report.md", ranking: "ranking.json" },
		elapsedMs: 1,
		finishedAt: new Date().toISOString(),
	};
}

void describe("VF attempt cleanup (real git, no supervisor)", () => {
	isolateGitForSuite();

	void it("keeps the folder of a live detached child that has no runtime entry in a record without launch intents", async () => {
		const fixture = await run("vf-finalize-unknown-entry", 1);
		const { manifest } = fixture;
		const folder = manifest.request.candidates[0].worktree;
		// A child started in the folder whose PID never reached the record (a crash before the PID write).

		const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000);"], {
			cwd: folder,
			detached: true,
			stdio: "ignore",
		});

		child.unref();
		adoptFixtureGroup(child.pid ?? 0);
		delete manifest.launchIntents;
		finalFailure(manifest);

		assert.deepEqual(attemptLaunch(manifest, 1), { kind: "unknown" });
		const [attempt] = await finalizeAttempts(manifest, fixture.claims);

		assert.equal(attempt.outcome, "kept", JSON.stringify(attempt));
		assert.match(attempt.reason ?? "", /no process identity was recorded/);
		assert.equal(existsSync(folder), true, "the folder of a possibly running child stays");
	});

	void it("settles an attempt whose launch intent has no recorded process: never captured, never a candidate, folder kept", async () => {
		const fixture = await run("vf-finalize-intent-only", 1);
		const { manifest } = fixture;
		const folder = manifest.request.candidates[0].worktree;
		writeFileSync(join(folder, "work.txt"), "maybe written by a running child\n");
		manifest.launchIntents = [1];

		assert.equal(settleUnknownLaunches(manifest), 1);
		assert.equal(settleUnknownLaunches(manifest), 0, "an attempt is settled once");
		const [runtime] = manifest.candidates;
		assert.equal(runtime.settled, true);
		assert.match(runtime.captureError ?? "", /whether its process started is unknown/);

		await captureStoppedAttempts(manifest, 0);
		assert.equal(runtime.capture, undefined, "an unknown attempt is never captured");

		finalFailure(manifest);
		const [attempt] = await finalizeAttempts(manifest, fixture.claims);

		assert.equal(attempt.outcome, "kept", JSON.stringify(attempt));
		assert.equal(existsSync(join(folder, "work.txt")), true);
		assert.equal(
			gitLine(fixture.repo, ["rev-parse", manifest.request.candidates[0].internalBranch]),
			manifest.request.launchSnapshot?.commit,
		);
	});

	void it("removes the folder of an attempt the record proves never started, and keeps its branch", async () => {
		const fixture = await run("vf-finalize-never-started", 1);
		const { manifest } = fixture;
		const spec = manifest.request.candidates[0];
		finalFailure(manifest);

		assert.deepEqual(attemptLaunch(manifest, 1), { kind: "never-started" });
		const [attempt] = await finalizeAttempts(manifest, fixture.claims);

		assert.equal(attempt.outcome, "removed", JSON.stringify(attempt));
		assert.equal(existsSync(spec.worktree), false);
		assert.equal(gitLine(fixture.repo, ["rev-parse", spec.internalBranch]), manifest.request.launchSnapshot?.commit);
	});

	void it("removes a recorded attempt only once its process group is proven gone", async () => {
		const fixture = await run("vf-finalize-identity", 2);
		const { manifest } = fixture;
		const live = startSleeperGroup();
		const reaped = await reapedIdentity();
		manifest.launchIntents = [1, 2];
		manifest.candidates = [settledRuntime(1, live.pid), settledRuntime(2, reaped.pid)];
		finalFailure(manifest);

		const [first, second] = await finalizeAttempts(manifest, fixture.claims);

		assert.equal(first.outcome, "kept", JSON.stringify(first));
		assert.match(first.reason ?? "", /is not proven stopped/);
		assert.equal(existsSync(manifest.request.candidates[0].worktree), true);
		assert.equal(second.outcome, "removed", JSON.stringify(second));
		assert.equal(existsSync(manifest.request.candidates[1].worktree), false);
	});

	void it("carries a rescue made when the attempt stopped into the final outcome and the footer", async () => {
		const fixture = await run("vf-finalize-rescue", 1);
		const { manifest } = fixture;
		const spec = manifest.request.candidates[0];
		gitOut(spec.worktree, ["switch", "--quiet", "-c", "user-branch"]);
		writeFileSync(join(spec.worktree, "rescued.txt"), "work off the attempt branch\n");
		const reaped = await reapedIdentity();
		manifest.launchIntents = [1];
		manifest.candidates = [settledRuntime(1, reaped.pid)];

		await captureStoppedAttempts(manifest, 1_000);
		const rescueBranch = `${spec.internalBranch}-rescue-1`;
		assert.equal(manifest.candidates[0].rescue?.branch, rescueBranch);

		finalFailure(manifest);
		const [attempt] = await finalizeAttempts(manifest, fixture.claims);

		assert.equal(attempt.outcome, "rescued", JSON.stringify(attempt));
		assert.equal(attempt.rescueBranch, rescueBranch);
		assert.equal(attempt.captureCommit, gitLine(fixture.repo, ["rev-parse", rescueBranch]));
		assert.equal(
			gitLine(fixture.repo, ["show", `${attempt.captureCommit}:rescued.txt`]),
			"work off the attempt branch",
		);
		assert.equal(gitLine(fixture.repo, ["branch", "--list", `${rescueBranch}-rescue-*`]), "", "no second rescue");
		assert.equal(existsSync(spec.worktree), true);

		const result = manifest.result;
		assert.ok(result, "the final outcome is recorded");
		manifest.result = { ...result, attempts: [attempt] };

		const summary = verifiedRunToSubagentResult(
			manifest,
			fixture.runDir,
			{ name: "vf", task: "t" },
			Date.now(),
		).summary;

		assert.ok(summary.includes(`rescue branch \`${rescueBranch}\``), summary);
	});

	void it("finishes an interrupted cleanup idempotently and marks the run for a cleanup-only replacement", async () => {
		const fixture = await run("vf-finalize-resume", 2);
		const { manifest } = fixture;
		finalFailure(manifest);
		const dead = await reapedIdentity();
		manifest.lease = { pid: dead.pid, label: "node", startedAt: manifest.createdAt, heartbeatAt: manifest.createdAt };
		writeVerifiedRunManifest(fixture.runDir, manifest);

		assert.equal(isFinalCleanupPending(manifest), true, "final, but no attempt is recorded as finished");
		assert.equal(isVerifiedRunOrphaned(attachVerifiedRun(fixture.runDir)), true, "a dead supervisor left the cleanup");

		// The predecessor removed the first folder and stopped before recording anything.
		const [first] = await finalizeAttempts(
			{ ...manifest, request: { ...manifest.request, candidates: [manifest.request.candidates[0]] } },
			fixture.claims,
		);

		assert.equal(first.outcome, "removed");

		const attempts = await finalizeAttempts(manifest, fixture.claims);
		assert.deepEqual(
			attempts.map((attempt) => attempt.outcome),
			["removed", "removed"],
		);
		assert.equal(attempts[0].captureCommit, first.captureCommit, "the replacement reports the predecessor's removal");

		const result = manifest.result;
		assert.ok(result, "the final outcome is recorded");
		manifest.result = { ...result, attempts };
		writeVerifiedRunManifest(fixture.runDir, manifest);
		assert.equal(isFinalCleanupPending(manifest), false);
		assert.equal(
			isVerifiedRunOrphaned(attachVerifiedRun(fixture.runDir)),
			false,
			"a finished cleanup needs no supervisor",
		);
	});
});

void describe("VF attempt claims, stop capture, and handoff (real git, no supervisor)", () => {
	isolateGitForSuite();

	void it("adopts handed-over claims, captures a stopped attempt on its branch, renders the handoff, and releases", async () => {
		const fixture = await run("vf-finalize-handover", 1);
		const { manifest } = fixture;
		const spec = manifest.request.candidates[0];
		writeFileSync(join(spec.worktree, "change.txt"), "attempt work\n");
		const me = supervisorClaimant(manifest.runId, process.pid, await readOwnProcessGroup());

		await handOverClaim(fixture.attempts[0].claim, me);
		const owned = new Map();

		await ownAttemptClaims(manifest, owned, 1_000);
		assert.deepEqual([...owned.keys()], [1], "the supervisor adopts the claim handed to it");

		const reaped = await reapedIdentity();
		manifest.launchIntents = [1];
		manifest.candidates = [settledRuntime(1, reaped.pid)];
		await captureStoppedAttempts(manifest, 1_000);
		const capture = manifest.candidates[0].capture;

		assert.ok(capture, manifest.candidates[0].captureError);
		assert.equal(capture.changed, true);
		assert.equal(gitLine(fixture.repo, ["rev-parse", spec.internalBranch]), capture.commit);
		assert.equal(existsSync(spec.worktree), true, "the stop capture keeps the folder");

		const handoff = await winnerHandoff(manifest, 1);

		assert.equal(handoff.branch, spec.internalBranch);
		assert.equal(handoff.captureCommit, capture.commit);
		assert.equal(handoff.hasChanges, true);
		assert.ok(handoff.text.includes(spec.internalBranch), handoff.text);

		assert.deepEqual(await releaseAttemptClaims(owned), []);
		assert.equal(existsSync(join(spec.recordsFolder ?? "", "claim")), false, "the claim is released");
	});

	void it("discards attempts whose children never started: worktrees, branches, and records go", async () => {
		const fixture = await run("vf-finalize-discard", 2);
		const cause = new Error("the supervisor could not start");

		await assert.rejects(discardAttemptWorktrees(fixture.attempts, cause), (error) => error === cause);

		for (const spec of fixture.manifest.request.candidates) {
			assert.equal(existsSync(spec.worktree), false, spec.worktree);
			assert.equal(existsSync(spec.recordsFolder ?? ""), false, "the records folder goes");
		}

		assert.equal(gitLine(fixture.repo, ["branch", "--list", "pi-subagents/vf/*"]), "", "no attempt ran on its branch");
	});
});

/** One session JSONL message line. */
function sessionMessage(id: string, parentId: string | null, role: string, text: string): string {
	return JSON.stringify({
		type: "message",
		id,
		parentId,
		timestamp: "2026-10-23T00:00:00Z",
		message: { role, content: [{ type: "text", text }] },
	});
}

/** A finished attempt's session, as a candidate writes it: the task, then its final report. */
function writeFinishedSession(sessionFile: string, report: string): void {
	const lines = [sessionMessage("m1", null, "user", "task"), sessionMessage("m2", "m1", "assistant", report)];

	mkdirSync(dirname(sessionFile), { recursive: true });
	writeFileSync(sessionFile, `${lines.join("\n")}\n`);
}

/** Every attempt branch and its tip, to prove a step moved no ref. */
function attemptRefs(repo: string): string {
	return gitOut(repo, ["for-each-ref", "--format=%(refname) %(objectname)", "refs/heads/pi-subagents"]);
}

void describe("VF stop capture and candidate selection (real git, real processes, no supervisor)", () => {
	isolateGitForSuite();

	void it("never snapshots an attempt whose process group is still live: no capture, no ref moves, folder kept", async () => {
		const fixture = await run("vf-stop-live", 1);
		const { manifest } = fixture;
		const spec = manifest.request.candidates[0];
		writeFileSync(join(spec.worktree, "work.txt"), "written while the attempt still runs\n");
		const live = startSleeperGroup();
		manifest.launchIntents = [1];
		manifest.candidates = [settledRuntime(1, live.pid)];
		const refsBefore = attemptRefs(fixture.repo);

		// Bounded: the stop proof is retried until this deadline, then the attempt is reported unproven.
		await captureStoppedAttempts(manifest, 500);
		const [runtime] = manifest.candidates;

		assert.equal(runtime.capture, undefined, "a live attempt is never captured");
		assert.equal(runtime.rescue, undefined);
		assert.match(
			runtime.captureError ?? "",
			new RegExp(`is not proven stopped \\(PID ${live.pid}, process group ${live.pid}\\)`),
		);
		assert.equal(attemptRefs(fixture.repo), refsBefore, "no branch moved and no rescue branch appeared");
		assert.equal(gitLine(fixture.repo, ["rev-parse", spec.internalBranch]), manifest.request.launchSnapshot?.commit);
		assert.equal((await readRecord(spec.recordsFolder ?? "")).lastCaptureCommit, null, "no capture was recorded");
		assert.equal(existsSync(join(spec.worktree, "work.txt")), true, "the folder and its work stay");
	});

	void it("excludes a completed attempt without a saved capture from verifier selection", async () => {
		const fixture = await run("vf-select-saved-only", 2);
		const { manifest } = fixture;
		const [first, second] = manifest.request.candidates;

		for (const spec of manifest.request.candidates) {
			writeFileSync(join(spec.worktree, "change.txt"), `work of w${spec.index}\n`);
			writeFinishedSession(spec.sessionFile, `Final report of w${spec.index}: done.`);
		}

		// Both exited 0; w1's group is gone and is captured, w2's group still runs, so it has no saved capture.
		const reaped = await reapedIdentity();
		const live = startSleeperGroup();
		manifest.launchIntents = [1, 2];
		manifest.candidates = [settledRuntime(1, reaped.pid), settledRuntime(2, live.pid)];

		await captureStoppedAttempts(manifest, 500);
		assert.ok(manifest.candidates[0].capture, manifest.candidates[0].captureError);
		assert.equal(manifest.candidates[1].capture, undefined);

		const settled = settleCandidates(manifest);

		assert.equal(settled[0].completed, true);
		assert.equal(settled[1].completed, false, "an attempt without a saved capture is not a candidate");
		assert.equal(settled[1].distinctKey, null);
		assert.match(settled[1].snapshotError ?? "", /is not proven stopped/);

		const { distinct } = collapseDuplicates(settled);

		assert.deepEqual(
			distinct.map((candidate) => candidate.spec.index),
			[first.index],
		);
		// Selection needs two saved candidates; it fails before any verifier call, never ranking w2.
		await assert.rejects(
			selectWinner(manifest, fixture.runDir, distinct, [], []),
			(error) => error instanceof SettleAbort && error.code === "insufficient-distinct-candidates",
		);
		assert.equal(existsSync(second.worktree), true, "the uncaptured attempt keeps its folder");
	});
});
