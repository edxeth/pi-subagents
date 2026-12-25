import { spawn } from "node:child_process";
import { existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { after, describe, it } from "node:test";
import { readOwnProcessGroup } from "../../src/process/process-table.ts";
import { ownAttemptClaims, releaseAttemptClaims, supervisorClaimant } from "../../src/vf/run/attempt-claims.ts";
import { discardAttemptsAndThrow } from "../../src/vf/run/attempt-provision.ts";
import { isVerifiedRunOrphaned } from "../../src/vf/run/client.ts";
import { handOverClaim } from "../../src/worktree/claim.ts";
import { readRecord } from "../../src/worktree/record.ts";
import { verifiedRunToSubagentResult } from "../../src/vf/run/run-report.ts";
import { verifiedRunPhase } from "../../src/vf/run/run-finality.ts";
import { readVerifiedRunManifest, writeVerifiedRunManifest, type VerifiedRunManifest } from "../../src/vf/run/types.ts";
import {
	attemptLaunch,
	captureStoppedAttempts,
	finalizeAttempts,
	settleUnknownLaunches,
	winnerHandoff,
} from "../../src/vf/supervisor/attempt-worktrees.ts";
import {
	collapseDuplicates,
	finishedCandidates,
	selectWinner,
	SettleAbort,
} from "../../src/vf/supervisor/verified-settle.ts";
import { gitLine, gitOut, isolateGitForSuite } from "../support/git-repository.ts";
import { assert, join, waitUntil } from "../support/index.ts";
import { adoptFixtureGroup, killFixtureGroups, reapedIdentity, startSleeperGroup } from "../support/process-groups.ts";
import { provisionAttemptRun, settledRuntime } from "../support/attempt-runs.ts";
import { RUN_TIMEOUT } from "../support/verified-runs.ts";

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

function finalFailure(manifest: VerifiedRunManifest) {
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

		await captureStoppedAttempts(manifest, RUN_TIMEOUT);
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

		assert.equal(verifiedRunPhase(manifest), "cleaning", "final, but no attempt is recorded as finished");
		assert.equal(
			isVerifiedRunOrphaned(readVerifiedRunManifest(fixture.runDir)),
			true,
			"a dead supervisor left the cleanup",
		);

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
		assert.equal(verifiedRunPhase(manifest), "done");
		assert.equal(
			isVerifiedRunOrphaned(readVerifiedRunManifest(fixture.runDir)),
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
		await captureStoppedAttempts(manifest, RUN_TIMEOUT);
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

		await assert.rejects(discardAttemptsAndThrow(fixture.attempts, cause), (error) => error === cause);

		for (const spec of fixture.manifest.request.candidates) {
			assert.equal(existsSync(spec.worktree), false, spec.worktree);
			assert.equal(existsSync(spec.recordsFolder ?? ""), false, "the records folder goes");
		}

		assert.equal(gitLine(fixture.repo, ["branch", "--list", "verifier/*"]), "", "no attempt ran on its branch");
	});
});

function sessionMessage(id: string, parentId: string | null, role: string, text: string) {
	return JSON.stringify({
		type: "message",
		id,
		parentId,
		timestamp: "2026-10-23T00:00:00Z",
		message: { role, content: [{ type: "text", text }] },
	});
}

function writeFinishedSession(sessionFile: string, report: string) {
	const lines = [sessionMessage("m1", null, "user", "task"), sessionMessage("m2", "m1", "assistant", report)];

	mkdirSync(dirname(sessionFile), { recursive: true });
	writeFileSync(sessionFile, `${lines.join("\n")}\n`);
}

function attemptRefs(repo: string) {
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

	void it("captures a stopped attempt while another one still runs, and the other one once it stopped", async () => {
		const fixture = await run("vf-stop-one-lingers", 2);
		const { manifest } = fixture;
		const reaped = await reapedIdentity();
		const live = startSleeperGroup();
		const stopped = settledRuntime(1, reaped.pid);
		const lingering = settledRuntime(2, live.pid);
		manifest.launchIntents = [1, 2];
		manifest.candidates = [stopped, lingering];

		const capturing = captureStoppedAttempts(manifest, RUN_TIMEOUT);
		await waitUntil(() => stopped.capture !== undefined, "the capture of the stopped attempt", RUN_TIMEOUT);

		assert.equal(lingering.capture, undefined, "the live attempt is not captured");

		process.kill(-live.pid, "SIGKILL");
		await capturing;

		assert.ok(lingering.capture, lingering.captureError);
	});

	void it("excludes a completed attempt without a saved capture from verifier selection", async () => {
		const fixture = await run("vf-select-saved-only", 2);
		const { manifest } = fixture;
		const [first, second] = manifest.request.candidates;

		for (const spec of manifest.request.candidates) {
			writeFileSync(join(spec.worktree, "change.txt"), `work of w${spec.index}\n`);
			writeFinishedSession(spec.sessionFile, `Final report of w${spec.index}: done.`);
		}

		const reaped = await reapedIdentity();
		const live = startSleeperGroup();
		manifest.launchIntents = [1, 2];
		manifest.candidates = [settledRuntime(1, reaped.pid)];
		await captureStoppedAttempts(manifest, RUN_TIMEOUT);
		manifest.candidates.push(settledRuntime(2, live.pid));
		await captureStoppedAttempts(manifest, 0);
		assert.ok(manifest.candidates[0].capture, manifest.candidates[0].captureError);
		assert.equal(manifest.candidates[1].capture, undefined);

		assert.match(manifest.candidates[1].captureError ?? "", /is not proven stopped/);

		const finished = finishedCandidates(manifest);

		assert.deepEqual(
			finished.map((candidate) => candidate.spec.index),
			[first.index],
			"an attempt without a saved capture is not a candidate",
		);
		await assert.rejects(
			selectWinner(manifest, fixture.runDir, collapseDuplicates(finished), new AbortController().signal),
			(error) => error instanceof SettleAbort && error.code === "insufficient-distinct-candidates",
		);
		assert.equal(existsSync(second.worktree), true, "the uncaptured attempt keeps its folder");
	});
});
