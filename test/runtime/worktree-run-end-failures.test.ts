import { chmodSync, existsSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { afterEach, describe, it } from "node:test";
import { routeSubagentOutcome } from "../../src/runtime/result-router.ts";
import { watchBackgroundSubagent } from "../../src/runtime/wiring.ts";
import { runEndFailureNote } from "../../src/runtime/worktree-handback.ts";
import { finishWorktreeRun, watchWorktreeRun } from "../../src/runtime/worktree-run-end.ts";
import { getWorktreeSidecarPath, readWorktreeSidecar } from "../../src/session/worktree-sidecar.ts";
import type { RunningSubagent, SubagentResult } from "../../src/types.ts";
import { readRecord } from "../../src/worktree/record.ts";
import { gitLine, gitOut, isolateGitForSuite } from "../support/git-repository.ts";
import { assert, createTestDir, join } from "../support/index.ts";
import { killFixtureGroups } from "../support/process-fixtures.ts";
import { sampleRecord } from "../support/worktree-records.ts";
import type { Fixture } from "../support/worktree-launch.ts";
import {
	CHANGE_FILES,
	childExited,
	exitedResult,
	holdRecordWrite,
	launchBackground,
	startWriter,
	useFakePi,
	worktreeOf,
} from "../support/worktree-run-end.ts";
import { recordingParent } from "./parent-messages.ts";

/**
 * Ticket 06, run ends that do not go the plain way: a capture that the child
 * left its branch for (rescue, decision 9), a branch the capture cannot use,
 * bookkeeping that fails after the capture, a claim that cannot be released,
 * and a watcher that fails. Each outcome reports what actually happened to
 * the folder, the branch, and the records, and no failure hides another fact.
 */

function routedText(running: RunningSubagent, result: SubagentResult): string {
	const parent = recordingParent();

	routeSubagentOutcome({ pi: parent.pi, running, result, formatElapsed: String, updateWidget: () => {} });
	assert.equal(parent.sent.length, 1, "the parent receives one message");

	return parent.sent[0].content;
}

/** Run `writer` with a fake pi that runs `body` and exits, to its run end. */
async function runToEnd(fixture: Fixture, body: string): Promise<{ running: RunningSubagent; result: SubagentResult }> {
	useFakePi(body);
	const running = await launchBackground(fixture);

	return { running, result: await watchBackgroundSubagent(running) };
}

/** Launch `writer` with a fake pi that runs `body`, let `prepare` change what the run end finds, then run it to its end. */
async function runPrepared(fixture: Fixture, body: string, prepare: (running: RunningSubagent) => void) {
	useFakePi(body);
	const running = await launchBackground(fixture);

	prepare(running);

	return { running, result: await watchBackgroundSubagent(running) };
}

/** The folder stays with nothing captured, the record says stopping, and the claim is released. */
async function assertKeptForSweep(fixture: Fixture, running: RunningSubagent): Promise<void> {
	const { record, recordsFolder } = worktreeOf(running);

	assert.ok(existsSync(join(record.worktreePath, "added.txt")), "the folder and the work stay");
	assert.equal(gitLine(fixture.repo, ["rev-parse", record.branch]), record.snapshotCommit, "nothing was captured");
	assert.equal((await readRecord(recordsFolder)).state, "stopping");
	assert.ok(!existsSync(join(recordsFolder, "claim")), "the claim is released for the sweep");
}

/** Run with the session folder read-only from the launch on, so the sidecar write after the capture fails. */
async function runWithUnwritableSessions(fixture: Fixture, body: string) {
	useFakePi(body);
	const running = await launchBackground(fixture);
	const sessions = dirname(running.sessionFile);

	chmodSync(sessions, 0o555);

	try {
		return { running, result: await watchBackgroundSubagent(running) };
	} finally {
		chmodSync(sessions, 0o755);
	}
}

void describe("run ends of worktree children that do not go the plain way", () => {
	isolateGitForSuite();
	afterEach(() => killFixtureGroups());

	void it("reports a removed folder and the handoff when the sidecar write after the removal fails", async () => {
		const fixture = startWriter("background");
		const { running, result } = await runWithUnwritableSessions(fixture, CHANGE_FILES);

		const { record } = worktreeOf(running);
		const text = routedText(running, result);
		assert.ok(!existsSync(record.worktreePath), "the capture removed the folder");
		assert.doesNotMatch(text, /was kept/, "a removed folder is never reported as kept");
		assert.match(text, /## Worktree handoff/);
		assert.ok(text.includes(`the worktree folder ${record.worktreePath} was removed`), text);
		assert.ok(text.includes(getWorktreeSidecarPath(running.sessionFile)), "the note names the sidecar that failed");
		assert.equal(gitOut(fixture.repo, ["show", `${record.branch}:top.txt`]), "changed\n", "the branch holds the work");
	});

	void it("keeps the branch and the records of a run without changes when the sidecar write fails", async () => {
		const fixture = startWriter("background");
		const { running, result } = await runWithUnwritableSessions(fixture, "exit 0");

		const { record, recordsFolder } = worktreeOf(running);
		const text = routedText(running, result);
		assert.ok(!existsSync(record.worktreePath), "the capture removed the folder");
		assert.match(text, /No changes/);
		assert.match(text, /so the branch .* and the records were kept/);
		assert.equal(gitLine(fixture.repo, ["rev-parse", record.branch]), record.snapshotCommit, "the branch is kept");
		assert.equal((await readRecord(recordsFolder)).state, "captured");
		assert.ok(!existsSync(join(recordsFolder, "claim")), "the claim is released");
	});

	void it("hands back a rescue capture when the child left its branch, keeping both branches and the folder", async () => {
		const fixture = startWriter("background");
		const { running, result } = await runToEnd(fixture, `${CHANGE_FILES}\ngit checkout --quiet --detach`);

		const { record, recordsFolder } = worktreeOf(running);
		const rescue = `${record.branch}-rescue-1`;
		assert.deepEqual(
			readWorktreeSidecar(running.sessionFile),
			{ lastCaptureCommit: null, handoffWithChangesDelivered: false },
			"a rescue does not move the last capture on the child branch",
		);
		const text = routedText(running, result);
		assert.ok(text.includes(rescue), text);
		assert.ok(text.includes(record.worktreePath), "the handoff names the kept folder");
		assert.ok(existsSync(record.worktreePath), "the folder stays");
		assert.equal(gitOut(fixture.repo, ["show", `${rescue}:top.txt`]), "changed\n", "the rescue branch holds the work");
		assert.equal(gitLine(fixture.repo, ["rev-parse", record.branch]), record.snapshotCommit, "the child branch stays");
		assert.equal((await readRecord(recordsFolder)).state, "captured");
		assert.ok(!existsSync(join(recordsFolder, "claim")), "the claim is released");
		assert.deepEqual(
			readWorktreeSidecar(running.sessionFile),
			{ lastCaptureCommit: null, handoffWithChangesDelivered: true },
			"the delivered rescue handoff had changes",
		);
	});

	void it("keeps the folder and says so when the child branch is gone and the capture cannot reach it", async () => {
		const fixture = startWriter("background");

		const { running, result } = await runToEnd(
			fixture,
			`${CHANGE_FILES}\ngit update-ref -d "$(git symbolic-ref HEAD)"`,
		);

		const { record, recordsFolder } = worktreeOf(running);
		const text = routedText(running, result);
		assert.ok(text.includes(`The child worktree ${record.worktreePath} was kept`), text);
		assert.match(text, /the capture did not reach the child branch: .*which does not exist/);
		assert.doesNotMatch(text, /## Worktree handoff/);
		assert.ok(existsSync(join(record.worktreePath, "added.txt")), "the folder and the work stay");
		assert.equal(readWorktreeSidecar(running.sessionFile), null, "no capture, no sidecar");
		assert.ok(!existsSync(join(recordsFolder, "claim")), "the claim is released");
	});

	void it("reports a failed claim release next to the handoff, losing nothing else", async () => {
		const fixture = startWriter("background");
		useFakePi(CHANGE_FILES);
		const running = await launchBackground(fixture);
		const worktree = worktreeOf(running);
		const { claim } = worktree;
		worktree.claim = { ...claim, release: () => Promise.reject(new Error("the claim was taken over")) };

		const result = await watchBackgroundSubagent(running);

		const text = routedText(running, result);
		assert.match(text, /## Worktree handoff/);
		assert.ok(text.includes(`Releasing the claim of ${worktree.recordsFolder} failed: the claim was taken over`), text);
		assert.ok(!existsSync(worktree.record.worktreePath), "the capture removed the folder");
		assert.equal((await readRecord(worktree.recordsFolder)).state, "captured");
		assert.equal(readWorktreeSidecar(running.sessionFile)?.handoffWithChangesDelivered, true);
		await claim.release();
	});

	void it("gives up a run whose watcher fails: the record says stopping, the claim is released, and the error goes on", async () => {
		const fixture = startWriter("background");
		useFakePi(CHANGE_FILES);
		const running = await launchBackground(fixture);
		const { record, recordsFolder } = worktreeOf(running);

		await assert.rejects(
			watchWorktreeRun(running, () => Promise.reject(new Error("the watcher broke"))),
			/the watcher broke/,
		);

		assert.equal((await readRecord(recordsFolder)).state, "stopping");
		assert.ok(!existsSync(join(recordsFolder, "claim")), "the claim is released for the sweep");
		assert.ok(existsSync(record.worktreePath), "the folder stays");
		assert.equal(gitLine(fixture.repo, ["rev-parse", record.branch]), record.snapshotCommit, "nothing was captured");
	});
	void it("captures nothing when the worktree sidecar cannot be used, and says so", async () => {
		const fixture = startWriter("background");

		const { running, result } = await runPrepared(fixture, CHANGE_FILES, (launched) => {
			writeFileSync(getWorktreeSidecarPath(launched.sessionFile), "{");
		});

		const text = routedText(running, result);
		assert.match(
			text,
			/nothing was captured, because the worktree sidecar cannot be used: the worktree sidecar .* cannot be read/,
		);
		await assertKeptForSweep(fixture, running);
	});

	void it("captures nothing when the child's recorded identity cannot be read, and says so", async () => {
		const fixture = startWriter("background");

		const { running, result } = await runPrepared(fixture, CHANGE_FILES, (launched) => {
			writeFileSync(join(worktreeOf(launched).recordsFolder, "child.json"), "not json");
		});

		const text = routedText(running, result);
		assert.match(text, /not proven stopped: proving it failed: .*child\.json/);
		await assertKeptForSweep(fixture, running);
	});

	void it("keeps the folder and reports every failure when the records cannot be written before the capture", async () => {
		const fixture = startWriter("background");
		let recordsFolder = "";

		try {
			const { running, result } = await runPrepared(fixture, CHANGE_FILES, (launched) => {
				recordsFolder = worktreeOf(launched).recordsFolder;
				chmodSync(recordsFolder, 0o555);
			});

			const { record } = worktreeOf(running);
			const text = routedText(running, result);
			assert.ok(text.includes(`The child worktree ${record.worktreePath} was kept`), text);
			assert.match(text, /the run end failed, so the folder stays: .*EACCES/);
			assert.ok(text.includes(`Marking the record in ${recordsFolder} as running failed`), text);
			assert.ok(text.includes(`Releasing the claim of ${recordsFolder} failed`), text);
			assert.ok(existsSync(join(record.worktreePath, "added.txt")), "the folder and the work stay");
			assert.equal(gitLine(fixture.repo, ["rev-parse", record.branch]), record.snapshotCommit, "nothing was captured");
		} finally {
			if (recordsFolder !== "") chmodSync(recordsFolder, 0o755);
		}
	});

	void it("keeps the branch and counts the run as changed when rendering the handoff fails", async () => {
		const fixture = startWriter("background");

		const { running, result } = await runPrepared(fixture, "exit 0", (launched) => {
			const worktree = worktreeOf(launched);
			worktree.record = { ...worktree.record, parentRoot: join(fixture.outer, "missing-parent-root") };
		});

		const { record, recordsFolder } = worktreeOf(running);
		const text = routedText(running, result);
		assert.match(text, /Rendering the handoff failed: /);
		assert.ok(text.includes(`holds the capture commit`), text);
		assert.doesNotMatch(text, /were removed/, "nothing is deleted without the rendered ranges");
		assert.ok(!existsSync(record.worktreePath), "the capture removed the folder");
		assert.equal(gitLine(fixture.repo, ["rev-parse", "--verify", record.branch]).length, 40, "the branch is kept");
		assert.equal((await readRecord(recordsFolder)).state, "captured");
		assert.equal(readWorktreeSidecar(running.sessionFile)?.handoffWithChangesDelivered, true, "counted as changes");
	});

	void it("reports records it cannot remove after deleting the branch of a run without changes", async () => {
		const fixture = startWriter("background");

		const { running, result } = await runPrepared(fixture, "exit 0", (launched) => {
			writeFileSync(join(worktreeOf(launched).recordsFolder, "foreign.txt"), "not ours\n");
		});

		const { record, recordsFolder } = worktreeOf(running);
		const text = routedText(running, result);
		assert.ok(
			text.includes(`removing its records ${recordsFolder} failed: refusing to remove the records folder`),
			text,
		);
		assert.equal(gitOut(fixture.repo, ["branch", "--list", record.branch]).trim(), "", "the branch is deleted");
		assert.ok(existsSync(join(recordsFolder, "foreign.txt")), "the records folder and its foreign file stay");
		assert.ok(!existsSync(join(recordsFolder, "claim")), "the claim is released");
	});

	void it("never reports a folder as kept when it is gone", () => {
		const missing = join(createTestDir(), "removed-worktree");

		const worktree = {
			claim: {
				folder: "/records",
				owner: { pid: 1, pgid: 1, sessionId: "s", nonce: "n" },
				release: () => Promise.resolve(),
			},
			record: sampleRecord({ worktreePath: missing }),
			recordsFolder: "/records",
			commonDir: "/common",
		};

		const note = runEndFailureNote(worktree, "a late failure");

		assert.doesNotMatch(note, /was kept/);
		assert.ok(
			note.includes(`The run end of the child worktree ${missing} failed after the folder was removed: a late failure`),
			note,
		);
		assert.ok(note.includes(`The branch \`${worktree.record.branch}\` holds what the capture saved`), note);
	});
	void it("keeps the unproven-stop notice, releases the claim, and reports a failed stopping record", async () => {
		const fixture = startWriter("background");
		useFakePi(CHANGE_FILES);
		const running = await launchBackground(fixture);
		await childExited(running);
		const { recordsFolder } = worktreeOf(running);
		const held = holdRecordWrite(recordsFolder, "stopping");

		try {
			const finishing = finishWorktreeRun(running, exitedResult(running, { timeoutKillFailed: true }));
			await held.reached;
			held.release(new Error("disk full"));
			const text = routedText(running, await finishing);

			assert.match(text, /not proven stopped: the runtime could not confirm that its kill stopped the child/);
			assert.ok(text.includes(`Writing the record in ${recordsFolder} as stopping failed: disk full`), text);
			assert.ok(!existsSync(join(recordsFolder, "claim")), "the claim is released all the same");
		} finally {
			held.restore();
		}
	});
});
