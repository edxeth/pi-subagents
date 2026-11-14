import { existsSync, writeFileSync } from "node:fs";
import { afterEach, describe, it } from "node:test";
import { resumeSubagentSession, type ResumeServiceRuntime } from "../../src/runtime/resume-service.ts";
import { watchBackgroundSubagent, watchSubagent } from "../../src/runtime/wiring.ts";
import type { RunningSubagent } from "../../src/types.ts";
import { isProcessProvenGone, type ProcessIdentity } from "../../src/worktree/liveness.ts";
import { readChildIdentity, writeChildIdentity } from "../../src/worktree/record.ts";
import { writeWorktreeSidecar } from "../../src/session/worktree-sidecar.ts";
import { isolateAmbientSpawnGrant } from "../support/ambient-spawn-grant.ts";
import { gitOut, isolateGitForSuite } from "../support/git-repository.ts";
import { assert, join } from "../support/index.ts";
import { adoptFixtureGroup, killFixtureGroups, reapedIdentity } from "../support/process-fixtures.ts";
import {
	type Fixture,
	registeredWorktrees,
	useFakeHerdrCoreTerminal,
	writeFakeHerdrCoreTerminal,
} from "../support/worktree-launch.ts";
import {
	childExited,
	launchBackground,
	launchInteractive,
	runEndNote,
	startWriter,
	useFakePi,
	worktreeOf,
} from "../support/worktree-run-end.ts";

/**
 * Resuming a worktree child whose start fails. Before the resumed child
 * starts, the identity in `child.json` (proven gone under the claim) is
 * removed, so a sweep cannot take the folder before the new child records its
 * own. A start that fails in a way that proves no child ran (the pane could
 * not be created, the process could not be spawned, the pane launcher
 * reported `.spawn-failed`) puts that identity back, so the same session can
 * be resumed again. A failure after which a child may run (the command may
 * have reached the pane) leaves no identity: the folder is not proven stopped.
 */

isolateAmbientSpawnGrant();

/** What the child-side module does on `session_start`: record its PID and process group in `child.json`. */
const RECORD_CHILD_IDENTITY =
	'printf \'{"pid":%s,"pgid":%s}\\n\' "$$" "$(ps -o pgid= -p $$ | tr -d \' \')" > "$PI_SUBAGENT_WORKTREE_RECORDS/child.json"';

function resumeRuntime(fixture: Fixture): ResumeServiceRuntime {
	return {
		isMuxAvailable: () => true,
		getShellReadyDelayMs: () => 0,
		watchBackgroundSubagent,
		watchSubagent,
		getWatcherSignal: (_running, controller) => controller.signal,
		startWidgetRefresh: () => {},
		getContextWindow: () => undefined,
		runningSubagents: new Map(),
		getParentSession: () => ({ sessionId: "resuming-parent-session", sessionFile: fixture.parentSession }),
	};
}

interface KeptChild {
	fixture: Fixture;
	running: RunningSubagent;
	/** The identity in `child.json`: a process that is gone. */
	identity: ProcessIdentity;
}

/**
 * Launch the writer in `mode` with a fake pi that exits at once, and keep
 * its folder as after its run: `child.json` names a process that is gone and
 * the parent gave the claim up.
 */
async function keptChild(mode: "background" | "interactive"): Promise<KeptChild> {
	const fixture = startWriter(mode);

	if (mode === "interactive") useFakeHerdrCoreTerminal(fixture, true);
	useFakePi(":");
	const running = mode === "interactive" ? await launchInteractive(fixture) : await launchBackground(fixture);

	if (mode === "background") await childExited(running);
	const worktree = worktreeOf(running);
	const identity = await reapedIdentity();
	await writeChildIdentity(worktree.recordsFolder, identity);
	await worktree.claim.release();

	return { fixture, running, identity };
}

/** Replace the fake herdr-core with one whose `command` fails: `run` cannot open a terminal, or `send` fails. */
function breakHerdrCore(fixture: Fixture, command: "run" | "send"): void {
	if (command === "run") {
		const failure = `printf '%s\\n' '{"error":{"kind":"internal","message":"no room for a pane","hint":"x"}}' >&2; exit 1`;

		writeFakeHerdrCoreTerminal(fixture, ":", failure);

		return;
	}

	writeFakeHerdrCoreTerminal(fixture, "exit 1");
}

function resume(fixture: Fixture, running: RunningSubagent): Promise<RunningSubagent> {
	return resumeSubagentSession({ sessionFile: running.sessionFile, task: "Continue." }, resumeRuntime(fixture));
}

/** The failed resume left the folder, the identity `expected` (null: none), and no claim. */
async function assertFailedResumeLeft(running: RunningSubagent, expected: ProcessIdentity | null): Promise<void> {
	const { record, recordsFolder } = worktreeOf(running);

	assert.deepEqual(await readChildIdentity(recordsFolder), expected);
	assert.ok(!existsSync(join(recordsFolder, "claim")), "the claim is released");
	assert.ok(existsSync(record.worktreePath), "the folder stays");
}

/**
 * A fake herdr-core whose terminals run their command in a process group of their own,
 * as real terminals do. With
 * `failAfterIdentityIn`, the send starts the command, waits until the child
 * wrote `child.json` in that records folder, and then reports a failure.
 *
 * The send starts a reaper in the background and returns at once. The reaper
 * stays outside the pane's group, starts the pane shell in a group of its own,
 * and waits for it (Node keeps running while the spawned child runs, and
 * reaps it when it exits). So the pane shell is reaped at once. Without
 * the reaper, the pane shell is orphaned, and a test runner that is a child
 * subreaper and reaps only at its end (the quality gate's coverage runner)
 * keeps it as a zombie in the pane's group. Proof of stop counts zombies
 * (`src/worktree/liveness.ts`), so the run would never be proven stopped.
 */
function useDetachedHerdrCore(fixture: Fixture, failAfterIdentityIn?: string): void {
	const reaper = join(fixture.outer, "pane-reaper.cjs");

	writeFileSync(
		reaper,
		'require("node:child_process").spawn("/bin/sh", ["-c", process.argv[2]], { detached: true, stdio: "ignore" });\n',
	);

	const after = failAfterIdentityIn
		? `i=0; while [ ! -e '${failAfterIdentityIn}/child.json' ] && [ $i -lt 100 ]; do sleep 0.1; i=$((i+1)); done; exit 1`
		: ":";

	writeFakeHerdrCoreTerminal(fixture, `'${process.execPath}' '${reaper}' "$3" </dev/null >/dev/null 2>&1 & ${after}`);
}

/** A second resume of the same session starts its child, which records its own identity, changes a file, and ends. */
async function assertResumesAgain(
	fixture: Fixture,
	running: RunningSubagent,
	previous: ProcessIdentity,
): Promise<void> {
	useFakePi(`${RECORD_CHILD_IDENTITY}\nprintf 'resumed\\n' > resumed.txt`);
	const resumed = await resume(fixture, running);

	assert.ok(resumed.completionPromise, "the resumed run is watched");
	// The run end keeps the records either way: a changed run is captured, and the fake herdr-core runs the terminal in
	// the test runner's process group, so an interactive child is never proven stopped here.
	assert.ok(runEndNote(await resumed.completionPromise).length > 0, "the resumed run ended");
	const identity = await readChildIdentity(worktreeOf(running).recordsFolder);
	assert.ok(identity && identity.pid !== previous.pid, "the resumed child recorded its own identity");
}

void describe("resuming a worktree child whose start fails", () => {
	isolateGitForSuite();
	afterEach(killFixtureGroups);

	void it("puts the stopped child's identity back when the pane cannot be created, and resumes once herdr-core works", async () => {
		const { fixture, running, identity } = await keptChild("interactive");
		breakHerdrCore(fixture, "run");

		await assert.rejects(resume(fixture, running), /no room for a pane/);
		await assertFailedResumeLeft(running, identity);

		useFakeHerdrCoreTerminal(fixture, true);
		await assertResumesAgain(fixture, running, identity);
	});

	void it("puts the identity back when the pane launcher reports that the child could not start", async () => {
		const { fixture, running, identity } = await keptChild("interactive");
		process.env.PI_SUBAGENT_PI_COMMAND = join(fixture.outer, "no-such-pi");

		await assert.rejects(resume(fixture, running), /could not start the resumed child/);
		await assertFailedResumeLeft(running, identity);

		await assertResumesAgain(fixture, running, identity);
	});

	void it("puts the identity back when a background child cannot be spawned, and resumes once it can", async () => {
		const { fixture, running, identity } = await keptChild("background");
		process.env.PI_SUBAGENT_PI_COMMAND = join(fixture.outer, "no-such-pi");

		await assert.rejects(resume(fixture, running), /ENOENT/);
		await assertFailedResumeLeft(running, identity);

		await assertResumesAgain(fixture, running, identity);
	});

	void it("leaves no identity when the command may have reached the pane", async () => {
		const { fixture, running } = await keptChild("interactive");
		breakHerdrCore(fixture, "send");

		await assert.rejects(resume(fixture, running));
		await assertFailedResumeLeft(running, null);
	});
	void it("keeps a recreated worktree, without an identity, when the send fails after the child may have started", async () => {
		const { fixture, running } = await keptChild("interactive");
		const { record, recordsFolder } = worktreeOf(running);
		gitOut(fixture.repo, ["worktree", "unlock", record.worktreePath]);
		gitOut(fixture.repo, ["worktree", "remove", record.worktreePath]);
		const gate = join(fixture.outer, "replacement-exits");
		useDetachedHerdrCore(fixture, recordsFolder);
		useFakePi(`${RECORD_CHILD_IDENTITY}\nwhile [ ! -e '${gate}' ]; do sleep 0.1; done`);

		try {
			await assert.rejects(resume(fixture, running), /may have started/);

			const replacement = await readChildIdentity(recordsFolder);
			assert.ok(replacement, "the replacement recorded its identity");
			adoptFixtureGroup(replacement.pgid);
			assert.equal(await isProcessProvenGone(replacement), false, "the replacement still runs");
			assert.ok(existsSync(join(record.worktreePath, "top.txt")), "its recreated folder is kept");
			assert.ok(registeredWorktrees(fixture.repo).includes(`worktree ${record.worktreePath}`), "and registered");
			assert.ok(!existsSync(join(recordsFolder, "claim")), "the claim is released");
		} finally {
			writeFileSync(gate, "");
		}
	});

	void it("rolls a new launch snapshot back when the pane cannot be created, and resumes once herdr-core works", async () => {
		const fixture = startWriter("interactive");
		useFakeHerdrCoreTerminal(fixture, true);
		useDetachedHerdrCore(fixture);
		useFakePi(RECORD_CHILD_IDENTITY);
		const running = await launchInteractive(fixture);
		const { record, recordsFolder } = worktreeOf(running);
		await watchSubagent(running, new AbortController().signal);
		assert.ok(!existsSync(recordsFolder), "the no-change run end removed the records");
		assert.equal(gitOut(fixture.repo, ["branch", "--list", record.branch]).trim(), "", "and the branch");
		writeWorktreeSidecar(running.sessionFile, { lastCaptureCommit: null, handoffWithChangesDelivered: false });
		breakHerdrCore(fixture, "run");

		await assert.rejects(resume(fixture, running), /no room for a pane/);

		assert.ok(!existsSync(recordsFolder), "the new record and its records folder are gone");
		assert.equal(gitOut(fixture.repo, ["branch", "--list", record.branch]).trim(), "", "the new branch is gone");
		assert.ok(!existsSync(record.worktreePath), "the new folder is gone");

		useDetachedHerdrCore(fixture);
		useFakePi(`${RECORD_CHILD_IDENTITY}\nprintf 'resumed\\n' > resumed.txt`);
		const resumed = await resume(fixture, running);
		assert.ok(resumed.completionPromise);
		assert.match(runEndNote(await resumed.completionPromise), /## Worktree handoff/, "the same session resumes");
	});

	void it("puts the identity back when the background invocation is invalid or refused at once, and resumes once fixed", async () => {
		const { fixture, running, identity } = await keptChild("background");
		useFakePi(":");
		const fakePi = process.env.PI_SUBAGENT_PI_COMMAND ?? "";

		process.env.PI_SUBAGENT_PI_COMMAND = `'${fakePi}`;
		await assert.rejects(resume(fixture, running), /unterminated quote/);
		await assertFailedResumeLeft(running, identity);

		// A model ref with a NUL character: Node refuses the spawn arguments before it starts anything.
		process.env.PI_SUBAGENT_PI_COMMAND = fakePi;
		await assert.rejects(
			resumeSubagentSession(
				{ sessionFile: running.sessionFile, task: "Continue.", model: "provider/model\u0000" },
				resumeRuntime(fixture),
			),
			/null bytes/,
		);
		await assertFailedResumeLeft(running, identity);

		await assertResumesAgain(fixture, running, identity);
	});
});
