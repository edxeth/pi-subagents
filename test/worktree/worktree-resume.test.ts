import { watchBackgroundSubagent, watchSubagent } from "../../src/launch/child-run-runtime.ts";
import {
	chmodSync,
	existsSync,
	mkdirSync,
	readFileSync,
	renameSync,
	symlinkSync,
	unlinkSync,
	writeFileSync,
} from "node:fs";
import { once } from "node:events";
import { dirname } from "node:path";
import { afterEach, describe, it } from "node:test";
import { launchBackgroundSubagentWithRuntime } from "../../src/launch/process/background.ts";
import { routeSubagentOutcome } from "../../src/child-run/result-router.ts";
import { resumeSubagentSession, type ResumeServiceRuntime } from "../../src/resume/resume-service.ts";
import { mergeResumeInvocationMetadata } from "../../src/resume/resume-invocation.ts";
import { prepareWorktreeResume } from "../../src/worktree/lifecycle/worktree-resume.ts";
import { readSubagentLaunchMetadataEntries } from "../../src/session/launch-metadata-reader.ts";
import type { PersistedWorktreeLaunchMetadata } from "../../src/session/session-files.ts";
import { getWorktreeSidecarPath, readWorktreeSidecar } from "../../src/worktree/lifecycle/worktree-sidecar.ts";
import type { RunningSubagent, SubagentResult } from "../../src/types.ts";
import { acquireClaim } from "../../src/worktree/claim.ts";
import { readChildIdentity, readRecord, writeChildIdentity, writeRecord } from "../../src/worktree/record.ts";
import { sweepLeftoverWorktrees } from "../../src/worktree/lifecycle/sweep.ts";
import { isolateAmbientSpawnGrant } from "../support/ambient-spawn-grant.ts";
import { gitLine, gitOut, isolateGitForSuite } from "../support/git-repository.ts";
import { assert, createTestDir, join, writeExecutable } from "../support/index.ts";
import { killFixtureGroups, reapedIdentity, startSleeperGroup } from "../support/process-groups.ts";
import {
	type Fixture,
	launchContext,
	params,
	projectAgents,
	registeredWorktrees,
	startFixture,
	write,
	writeAgent,
} from "../support/worktree-launch.ts";
import { recordingParent } from "../support/parent-messages.ts";

isolateAmbientSpawnGrant();

const RESUMING_SESSION_ID = "resuming-parent-session";

const RECORD_CHILD_IDENTITY =
	'printf \'{"pid":%s,"pgid":%s}\\n\' "$$" "$(ps -o pgid= -p $$ | tr -d \' \')" > "$PI_SUBAGENT_WORKTREE_RECORDS/child.json"';

function useFakePi(body: string) {
	process.env.PI_SUBAGENT_PI_COMMAND = writeExecutable(
		createTestDir(),
		"fake-pi",
		`#!/bin/sh\ncat > /dev/null\n${RECORD_CHILD_IDENTITY}\n${body}\n`,
	);
}

function useLoggingPi(log: string, body: string) {
	useFakePi(
		[
			`exec > '${log}'`,
			"printf 'CWD=%s\\n' \"$(pwd)\"",
			"printf 'PATH_ENV=%s\\n' \"$PI_SUBAGENT_WORKTREE_PATH\"",
			"printf 'BRANCH_ENV=%s\\n' \"$PI_SUBAGENT_WORKTREE_BRANCH\"",
			"printf 'RECORDS_ENV=%s\\n' \"$PI_SUBAGENT_WORKTREE_RECORDS\"",
			"printf 'HEAD=%s\\n' \"$(git symbolic-ref HEAD)\"",
			"printf 'LOCKS=%s\\n' \"$(git worktree list --porcelain | grep -c '^locked pi-subagents$')\"",
			'printf \'TOP=%s\\n\' "$(cat "$PI_SUBAGENT_WORKTREE_PATH/top.txt")"',
			'printf \'INCLUDE=%s\\n\' "$(cat "$PI_SUBAGENT_WORKTREE_PATH/.env" 2>/dev/null)"',
			"printf 'CLAIM=%s\\n' \"$(tr -d '\\n' < \"$PI_SUBAGENT_WORKTREE_RECORDS/claim/owner.json\")\"",
			body,
		].join("\n"),
	);
}

function logged(log: string, key: string) {
	const line = readFileSync(log, "utf8")
		.split("\n")
		.find((entry) => entry.startsWith(`${key}=`));

	assert.ok(line !== undefined, `the child logged ${key}: ${readFileSync(log, "utf8")}`);

	return line.slice(key.length + 1);
}

function headerCwd(sessionFile: string) {
	const header: { cwd?: string } = JSON.parse(readFileSync(sessionFile, "utf8").split("\n")[0]);

	return header.cwd ?? "";
}

function startWriter() {
	const fixture = startFixture();

	writeAgent(projectAgents(fixture), "writer", "mode: background\nauto-exit: true\nworktree: true\ncwd: pkg/sub");
	write(fixture.repo, ".gitignore", ".pi/\n.env\n");
	write(fixture.repo, ".worktreeinclude", ".env\n");
	gitOut(fixture.repo, ["add", ".gitignore", ".worktreeinclude"]);
	gitOut(fixture.repo, ["commit", "--quiet", "--no-gpg-sign", "-m", "include list"]);
	write(fixture.repo, ".env", "launch\n");

	return fixture;
}

interface EndedRun {
	running: RunningSubagent;
	result: SubagentResult;
	delivered: string;
}

function deliver(running: RunningSubagent, result: SubagentResult) {
	const parent = recordingParent();

	routeSubagentOutcome({ pi: parent.pi, running, result });
	assert.equal(parent.sent.length, 1, "the parent receives one message");

	return parent.sent[0].content;
}

async function undeliveredFirstRun(fixture: Fixture, body: string) {
	useFakePi(body);

	const running = await launchBackgroundSubagentWithRuntime(
		params("writer"),
		launchContext(fixture.repo, fixture.parentSession),
		{ getContextWindow: () => undefined },
	);

	return { running, result: await watchBackgroundSubagent(running) };
}

async function firstRun(fixture: Fixture, body: string) {
	const { running, result } = await undeliveredFirstRun(fixture, body);
	const endedRun: EndedRun = { running, result, delivered: deliver(running, result) };

	return endedRun;
}

function worktreeOf(running: RunningSubagent) {
	assert.ok(running.worktree, "a worktree child keeps its worktree while it runs");

	return running.worktree;
}

function resumeRuntime(fixture: Fixture) {
	const resumeServiceRuntime: ResumeServiceRuntime = {
		isMuxAvailable: () => true,
		isHerdrAppSetup: () => true,
		watchBackgroundSubagent,
		watchSubagent,
		startWidgetRefresh: () => {},
		getContextWindow: () => undefined,
		runningSubagents: new Map(),
		getParentSession: () => ({ sessionId: RESUMING_SESSION_ID, sessionFile: fixture.parentSession }),
	};

	return resumeServiceRuntime;
}

async function resumeToEnd(fixture: Fixture, sessionFile: string) {
	const running = await resumeSubagentSession(
		{ requestedBy: "operator", hasUI: false, trustedProjectCwd: null, sessionFile, task: "Continue." },
		resumeRuntime(fixture),
	);

	assert.ok(running.completionPromise, "a resumed run is watched");

	const result = await running.completionPromise;

	const endedRun: EndedRun = { running, result, delivered: deliver(running, result) };

	return endedRun;
}

async function launchKept(fixture: Fixture, body: string, identity: { pid: number; pgid: number }) {
	useFakePi(body);

	const running = await launchBackgroundSubagentWithRuntime(
		params("writer"),
		launchContext(fixture.repo, fixture.parentSession),
		{ getContextWindow: () => undefined },
	);

	const worktree = worktreeOf(running);
	const child = running.childProcess;

	assert.ok(child, "a background launch spawns a child");

	if (child.exitCode === null && child.signalCode === null) {
		await new Promise<void>((resolve) => child.once("exit", () => resolve()));
	}

	await writeChildIdentity(worktree.recordsFolder, identity);
	await worktree.claim.release();

	return running;
}

async function assertResumeFails(fixture: Fixture, running: RunningSubagent, pattern: RegExp, named: string) {
	await assert.rejects(
		resumeSubagentSession(
			{ requestedBy: "operator", hasUI: false, trustedProjectCwd: null, sessionFile: running.sessionFile },
			resumeRuntime(fixture),
		),
		(error: Error) => {
			assert.match(error.message, pattern);
			assert.ok(error.message.includes(running.sessionFile), `the error names the session: ${error.message}`);
			assert.ok(error.message.includes(named), `the error names ${named}: ${error.message}`);

			return true;
		},
	);
	assert.ok(!existsSync(join(worktreeOf(running).recordsFolder, "claim")), "the claim is released");
}

async function assertPrepareFails(
	fixture: Fixture,
	sessionFile: string,
	changed: Partial<PersistedWorktreeLaunchMetadata>,
	agent: string,
	pattern: RegExp,
) {
	const metadata = readSubagentLaunchMetadataEntries(sessionFile)[0]?.worktree;
	assert.ok(metadata, "the launch persisted its worktree metadata");

	await assert.rejects(
		prepareWorktreeResume({
			sessionFile,
			metadata: { ...metadata, ...changed },
			agent,
			parent: { sessionId: RESUMING_SESSION_ID, sessionFile: fixture.parentSession },
		}),
		pattern,
	);
}

const CHANGE_TOP = "printf 'first run\\n' > \"$PI_SUBAGENT_WORKTREE_PATH/top.txt\"";

void describe("resuming a worktree child", () => {
	isolateGitForSuite();
	afterEach(killFixtureGroups);

	void it("recreates a removed folder from the child branch at the stored path, copies includes again, and hands back both ranges", async () => {
		const fixture = startWriter();
		const first = await firstRun(fixture, CHANGE_TOP);
		const { record, recordsFolder } = worktreeOf(first.running);
		const firstCapture = gitLine(fixture.repo, ["rev-parse", record.branch]);
		assert.match(first.delivered, /## Worktree handoff/);
		assert.ok(!existsSync(record.worktreePath), "the first run end removed the folder");
		assert.deepEqual(readWorktreeSidecar(first.running.sessionFile), {
			lastCaptureCommit: firstCapture,
			handoffWithChangesDelivered: true,
		});
		write(fixture.repo, ".env", "current\n");

		const log = join(fixture.outer, "resumed.log");
		useLoggingPi(log, "printf 'second run\\n' > added.txt");
		const resumed = await resumeToEnd(fixture, first.running.sessionFile);

		const childCwd = join(record.worktreePath, "pkg", "sub");
		assert.equal(logged(log, "CWD"), childCwd, "the child runs in <stored path>/<relative cwd>");
		assert.equal(headerCwd(first.running.sessionFile), childCwd, "the session header names the same folder");
		assert.equal(logged(log, "PATH_ENV"), record.worktreePath, "the worktree env is rebuilt");
		assert.equal(logged(log, "BRANCH_ENV"), record.branch);
		assert.equal(logged(log, "RECORDS_ENV"), recordsFolder);
		assert.equal(logged(log, "HEAD"), `refs/heads/${record.branch}`, "the folder is on the child branch");
		assert.equal(logged(log, "LOCKS"), "1", "the recreated worktree is locked");
		assert.equal(logged(log, "TOP"), "first run", "the folder holds the branch's work");
		assert.equal(logged(log, "INCLUDE"), "current", "includes are copied again from the parent's current files");
		assert.match(
			logged(log, "CLAIM"),
			new RegExp(`"sessionId":"${RESUMING_SESSION_ID}"`),
			"the resuming parent holds the claim",
		);
		assert.equal(resumed.running.worktree?.claim.owner.sessionId, RESUMING_SESSION_ID);

		const secondCapture = gitLine(fixture.repo, ["rev-parse", record.branch]);
		const delivered = resumed.delivered;
		assert.ok(delivered.includes(`- Launch snapshot: \`${record.snapshotCommit}\``), delivered);
		assert.ok(
			delivered.includes(`- Previous capture: \`${firstCapture}\``),
			"the own range starts at the last capture",
		);
		assert.ok(delivered.includes(`- Capture commit: \`${secondCapture}\``), delivered);
		assert.match(delivered, /All runs, from the launch snapshot to the capture commit/, "the whole range is reported");
		assert.match(
			delivered,
			/This run, from the previous capture to the capture commit/,
			"the run's own range is reported",
		);
		assert.ok(delivered.includes(`${record.snapshotCommit} ${secondCapture}`), "the whole-range command");
		assert.ok(delivered.includes(`${firstCapture} ${secondCapture}`), "the own-range command");
		assert.ok(!existsSync(record.worktreePath), "the resumed run end removed the folder again");
		assert.equal((await readRecord(recordsFolder)).state, "captured");
		assert.equal(readWorktreeSidecar(first.running.sessionFile)?.lastCaptureCommit, secondCapture);
	});

	void it("keeps the branch with an earlier run's undelivered work when the resumed run changes nothing", async () => {
		const fixture = startWriter();
		const first = await undeliveredFirstRun(fixture, `git reset --quiet --hard main\n${CHANGE_TOP}`);
		const { record } = worktreeOf(first.running);

		useFakePi(":");
		const resumed = await resumeToEnd(fixture, first.running.sessionFile);

		assert.equal(gitOut(fixture.repo, ["show", `${record.branch}:top.txt`]), "first run\n");
		assert.match(resumed.delivered, /top\.txt/, "the report lists the undelivered work");
		assert.doesNotMatch(resumed.delivered, /were removed/);
		assert.equal(
			readWorktreeSidecar(first.running.sessionFile)?.handoffWithChangesDelivered,
			true,
			"handing over the earlier work counts as a delivery",
		);
	});

	void it("keeps the branch and names the work a sweep saved when the resumed child puts the launch files back", async () => {
		const fixture = startWriter();
		const running = await launchKept(fixture, CHANGE_TOP, await reapedIdentity());
		const { record } = worktreeOf(running);
		await sweepLeftoverWorktrees({
			cwd: fixture.repo,
			claimant: () => Promise.resolve({ pid: process.pid, pgid: process.pid, sessionId: "sweeping-session" }),
		});
		const swept = gitLine(fixture.repo, ["rev-parse", record.branch]);
		assert.notEqual(swept, record.snapshotCommit, "the sweep saved the work");

		useFakePi('git checkout --quiet main -- "$PI_SUBAGENT_WORKTREE_PATH/top.txt"');
		const resumed = await resumeToEnd(fixture, running.sessionFile);

		assert.ok(resumed.delivered.includes(`- Previous capture: \`${swept}\``), resumed.delivered);
		gitOut(fixture.repo, ["merge-base", "--is-ancestor", swept, record.branch]);
	});

	void it("unlocks and prunes a missing locked registration at the stored path before it recreates the folder", async () => {
		const fixture = startWriter();
		const first = await firstRun(fixture, CHANGE_TOP);
		const { record } = worktreeOf(first.running);
		gitOut(fixture.repo, [
			"worktree",
			"add",
			"--quiet",
			"--lock",
			"--reason",
			"pi-subagents",
			record.worktreePath,
			record.branch,
		]);
		const moved = `${record.worktreePath}-moved`;
		renameSync(record.worktreePath, moved);
		const foreign = join(fixture.outer, "foreign");
		gitOut(fixture.repo, ["worktree", "add", "--quiet", "-b", "user-work", foreign]);
		renameSync(foreign, `${foreign}-moved`);

		const log = join(fixture.outer, "resumed.log");
		useLoggingPi(log, ":");
		const resumed = await resumeToEnd(fixture, first.running.sessionFile);

		assert.equal(logged(log, "HEAD"), `refs/heads/${record.branch}`);
		assert.equal(logged(log, "TOP"), "first run");
		assert.ok(existsSync(join(moved, "top.txt")), "the moved folder is not touched");
		assert.ok(registeredWorktrees(fixture.repo).includes(`worktree ${foreign}`), "the foreign registration stays");
		assert.ok(
			existsSync(join(fixture.repo, ".git", "worktrees", "foreign", "index")),
			"its admin folder keeps its index",
		);
		assert.match(resumed.delivered, /No changes in this run/);
		assert.ok(
			!registeredWorktrees(fixture.repo).some((line) => line === `worktree ${record.worktreePath}`),
			"the stale registration was pruned and the resumed worktree removed after its run",
		);
		assert.equal(gitLine(fixture.repo, ["rev-parse", record.branch]).length, 40, "the child branch stays");
	});

	void it("reuses the matching folder of a child proven stopped", async () => {
		const fixture = startWriter();
		const running = await launchKept(fixture, "printf 'kept\\n' > marker.txt", await reapedIdentity());
		const { record } = worktreeOf(running);

		const log = join(fixture.outer, "resumed.log");
		useLoggingPi(log, "printf 'MARKER=%s\\n' \"$(cat marker.txt)\"");
		const resumed = await resumeToEnd(fixture, running.sessionFile);

		assert.equal(logged(log, "CWD"), join(record.worktreePath, "pkg", "sub"));
		assert.equal(logged(log, "MARKER"), "kept", "the folder, with the earlier run's files, is reused");
		assert.match(resumed.delivered, /## Worktree handoff/);
		assert.ok(gitOut(fixture.repo, ["show", `${record.branch}:pkg/sub/marker.txt`]).includes("kept"));
	});

	void it("leaves no child.json until the resumed child writes it, so a sweep in that gap keeps the folder", async () => {
		const fixture = startWriter();
		const running = await launchKept(fixture, ":", await reapedIdentity());
		const { record, recordsFolder } = worktreeOf(running);
		const sessionStart = join(fixture.outer, "session-start");
		process.env.PI_SUBAGENT_PI_COMMAND = writeExecutable(
			createTestDir(),
			"fake-pi",
			`#!/bin/sh\ncat > /dev/null\nwhile [ ! -e '${sessionStart}' ]; do sleep 0.1; done\n${RECORD_CHILD_IDENTITY}\n`,
		);

		const resumed = await resumeSubagentSession(
			{
				requestedBy: "operator",
				hasUI: false,
				trustedProjectCwd: null,
				sessionFile: running.sessionFile,
				task: "Continue.",
			},
			resumeRuntime(fixture),
		);

		try {
			assert.ok(!existsSync(join(recordsFolder, "child.json")), "the stale identity is gone before the child starts");

			await worktreeOf(resumed).claim.release();

			const notice = await sweepLeftoverWorktrees({
				cwd: fixture.repo,
				claimant: () => Promise.resolve({ pid: process.pid, pgid: process.pid, sessionId: "sweeping-session" }),
			});

			assert.deepEqual(
				notice?.kept.map((kept) => kept.worktreePath),
				[record.worktreePath],
				"the sweep keeps the folder",
			);
			assert.match(notice?.kept[0]?.reason ?? "", /no process identity recorded/);
			assert.ok(existsSync(join(record.worktreePath, "top.txt")), "the folder stays");
		} finally {
			writeFileSync(sessionStart, "");
		}

		const child = resumed.childProcess;
		assert.ok(child, "the resumed child was spawned");

		if (child.exitCode === null && child.signalCode === null) await once(child, "exit");
		assert.equal((await readChildIdentity(recordsFolder))?.pid, child.pid, "the resumed child wrote its own identity");
		await resumed.completionPromise;
	});

	void it("fails, naming the folder, when the folder's HEAD is not on the child branch", async () => {
		const fixture = startWriter();
		const running = await launchKept(fixture, ":", await reapedIdentity());
		const { record } = worktreeOf(running);
		gitOut(record.worktreePath, ["switch", "--quiet", "-c", "user-branch"]);

		await assertResumeFails(fixture, running, /is not on the child branch/, record.worktreePath);

		assert.equal(gitLine(record.worktreePath, ["symbolic-ref", "HEAD"]), "refs/heads/user-branch", "HEAD is untouched");
		assert.equal((await readRecord(worktreeOf(running).recordsFolder)).state, record.state, "the record is untouched");
	});

	void it("fails, naming the folder, when the child still runs or is not proven stopped", async () => {
		const fixture = startWriter();
		const running = await launchKept(fixture, ":", startSleeperGroup());
		const { record, recordsFolder } = worktreeOf(running);

		await assertResumeFails(fixture, running, /still runs or is not proven stopped/, record.worktreePath);

		unlinkSync(join(recordsFolder, "child.json"));
		await assertResumeFails(fixture, running, /never recorded its process identity/, record.worktreePath);
		assert.ok(existsSync(record.worktreePath), "the folder stays");
	});

	void it("fails clearly when the integrator deleted a branch that holds handed-back changes, also after the sweep removed its records", async () => {
		const fixture = startWriter();
		const first = await firstRun(fixture, CHANGE_TOP);
		const { record, recordsFolder } = worktreeOf(first.running);
		gitOut(fixture.repo, ["branch", "-D", record.branch]);

		await assertResumeFails(fixture, first.running, /deleted after this child handed back changes/, record.branch);

		await sweepLeftoverWorktrees({
			cwd: fixture.repo,
			claimant: () => Promise.resolve({ pid: process.pid, pgid: process.pid, sessionId: "sweeping-session" }),
		});
		assert.ok(!existsSync(recordsFolder), "the sweep removed the records folder");

		await assertResumeFails(fixture, first.running, /deleted after this child handed back changes/, record.branch);

		assert.ok(!existsSync(recordsFolder), "the failed resume leaves no records folder");
		assert.ok(!existsSync(record.worktreePath), "no folder is created");
		assert.equal(gitOut(fixture.repo, ["branch", "--list", record.branch]).trim(), "", "no branch is created");
	});

	void it("fails when the branch is gone and neither a sidecar nor the record shows that no changes were handed back", async () => {
		const fixture = startWriter();
		const first = await firstRun(fixture, CHANGE_TOP);
		const { record } = worktreeOf(first.running);
		gitOut(fixture.repo, ["branch", "-D", record.branch]);
		unlinkSync(getWorktreeSidecarPath(first.running.sessionFile));

		await assertResumeFails(fixture, first.running, /neither a worktree sidecar nor a record/, record.branch);
		assert.equal(gitOut(fixture.repo, ["branch", "--list", record.branch]).trim(), "");
	});

	void it("fails without force when another worktree has the child branch checked out", async () => {
		const fixture = startWriter();
		const first = await firstRun(fixture, CHANGE_TOP);
		const { record } = worktreeOf(first.running);
		const elsewhere = join(fixture.outer, "elsewhere");
		gitOut(fixture.repo, ["worktree", "add", "--quiet", elsewhere, record.branch]);

		await assertResumeFails(fixture, first.running, /is checked out in the worktree/, elsewhere);

		assert.ok(!existsSync(record.worktreePath), "the stored path stays empty");
		assert.equal(gitLine(elsewhere, ["symbolic-ref", "HEAD"]), `refs/heads/${record.branch}`);
	});

	void it("gives a child that never handed back changes a new launch snapshot after the sweep removed its records", async () => {
		const fixture = startWriter();
		const first = await firstRun(fixture, ":");
		const { record, recordsFolder } = worktreeOf(first.running);
		assert.match(first.delivered, /No changes/);
		assert.ok(!existsSync(recordsFolder), "the no-change run end removed the records folder");
		assert.equal(readWorktreeSidecar(first.running.sessionFile)?.handoffWithChangesDelivered, false);
		write(fixture.repo, "top.txt", "parent edit\n");

		const log = join(fixture.outer, "resumed.log");
		useLoggingPi(log, "printf 'resumed\\n' > added.txt");
		const resumed = await resumeToEnd(fixture, first.running.sessionFile);

		assert.equal(logged(log, "TOP"), "parent edit", "the new launch snapshot holds the parent's current files");
		assert.equal(logged(log, "HEAD"), `refs/heads/${record.branch}`, "on a new child branch of the same name");
		const newRecord = await readRecord(recordsFolder);
		assert.notEqual(newRecord.snapshotCommit, record.snapshotCommit);
		assert.equal(gitLine(fixture.repo, ["rev-parse", `${record.branch}^`]), newRecord.snapshotCommit);
		assert.equal(
			gitLine(fixture.repo, ["log", "-1", "--format=%s", newRecord.snapshotCommit]),
			"pi-subagents launch snapshot",
		);
		const entries = readSubagentLaunchMetadataEntries(first.running.sessionFile);
		assert.equal(
			entries.at(-1)?.worktree?.snapshotCommit,
			newRecord.snapshotCommit,
			"the metadata names the new snapshot",
		);
		assert.ok(!resumed.delivered.includes("Previous capture"), "the ranges start at the new snapshot");
		assert.ok(resumed.delivered.includes(`- Launch snapshot: \`${newRecord.snapshotCommit}\``));
	});

	void it("fails closed, naming the session and changing nothing, for a malformed record", async () => {
		const fixture = startWriter();
		const first = await firstRun(fixture, CHANGE_TOP);
		const { record, recordsFolder } = worktreeOf(first.running);
		const recordFile = join(recordsFolder, "record.json");
		writeFileSync(recordFile, "{ not json");
		const tip = gitLine(fixture.repo, ["rev-parse", record.branch]);

		await assertResumeFails(fixture, first.running, /cannot be used/, recordFile);

		assert.equal(readFileSync(recordFile, "utf8"), "{ not json");
		assert.ok(!existsSync(record.worktreePath), "no folder is created");
		assert.equal(gitLine(fixture.repo, ["rev-parse", record.branch]), tip, "the branch is untouched");
	});

	void it("fails closed, naming the session, for a malformed worktree launch record", async () => {
		const fixture = startWriter();
		const first = await firstRun(fixture, CHANGE_TOP);
		const { record } = worktreeOf(first.running);
		const text = readFileSync(first.running.sessionFile, "utf8");
		const broken = text.replace(`"childId":"${record.childId}"`, '"childId":7');
		assert.notEqual(broken, text, "the fixture breaks the worktree launch record");
		writeFileSync(first.running.sessionFile, broken);

		await assertResumeFails(fixture, first.running, /child worktree record is malformed/, first.running.sessionFile);
		assert.ok(!existsSync(record.worktreePath), "no folder is created");
	});

	void it("fails naming the holder, and leaves its claim alone, when another live session holds the claim", async () => {
		const fixture = startWriter();
		const first = await firstRun(fixture, CHANGE_TOP);
		const { recordsFolder } = worktreeOf(first.running);
		const holder = startSleeperGroup();
		const held = await acquireClaim(recordsFolder, { ...holder, sessionId: "other-parent-session" });

		await assert.rejects(
			resumeSubagentSession(
				{ requestedBy: "operator", hasUI: false, trustedProjectCwd: null, sessionFile: first.running.sessionFile },
				resumeRuntime(fixture),
			),
			(error: Error) =>
				error.message.includes(first.running.sessionFile) && /held by session other-parent-session/.test(error.message),
		);

		assert.ok(existsSync(join(recordsFolder, "claim", "owner.json")), "the holder keeps its claim");
		await held.release();
	});

	void it("fails when the record names another folder or branch than the session", async () => {
		const fixture = startWriter();
		const first = await firstRun(fixture, CHANGE_TOP);
		const { record, recordsFolder } = worktreeOf(first.running);
		await writeRecord(recordsFolder, {
			...(await readRecord(recordsFolder)),
			branch: "pi-subagents/writer/someone-else",
		});

		await assertResumeFails(fixture, first.running, /but the session was launched in/, record.worktreePath);
		assert.ok(!existsSync(record.worktreePath), "no folder is created");
	});

	void it("fails, naming the folder, when a folder at the stored path is not the child's worktree", async () => {
		const fixture = startWriter();
		const first = await firstRun(fixture, CHANGE_TOP);
		const { record, recordsFolder } = worktreeOf(first.running);
		mkdirSync(record.worktreePath, { recursive: true });
		await writeChildIdentity(recordsFolder, await reapedIdentity());

		await assertResumeFails(fixture, first.running, /is not a worktree of the repository/, record.worktreePath);
		assert.ok(!registeredWorktrees(fixture.repo).includes(`worktree ${record.worktreePath}`), "nothing is registered");
	});

	void it("fails when the record is gone while the child branch exists", async () => {
		const fixture = startWriter();
		const first = await firstRun(fixture, CHANGE_TOP);
		const { record, recordsFolder } = worktreeOf(first.running);
		unlinkSync(join(recordsFolder, "record.json"));

		await assertResumeFails(fixture, first.running, /record\.json is missing while the child branch/, recordsFolder);
		assert.ok(!existsSync(record.worktreePath), "no folder is created");
	});

	void it("fails before taking a claim when the parent session's id is not known", async () => {
		const fixture = startWriter();
		const first = await firstRun(fixture, CHANGE_TOP);
		const runtime = resumeRuntime(fixture);

		delete runtime.getParentSession;

		await assert.rejects(
			resumeSubagentSession(
				{ requestedBy: "operator", hasUI: false, trustedProjectCwd: null, sessionFile: first.running.sessionFile },
				runtime,
			),
			/parent session's id is not known/,
		);
		assert.ok(!existsSync(join(worktreeOf(first.running).recordsFolder, "claim")));
	});

	void it("removes the recreated worktree, keeping the branch, when the include copy fails", async () => {
		const fixture = startWriter();
		const first = await firstRun(fixture, CHANGE_TOP);
		const { record } = worktreeOf(first.running);
		const tip = gitLine(fixture.repo, ["rev-parse", record.branch]);
		unlinkSync(join(fixture.repo, ".env"));
		symlinkSync(join(fixture.repo, "top.txt"), join(fixture.repo, ".env"));

		await assertResumeFails(fixture, first.running, /resolve into a protected checkout/, record.worktreePath);

		assert.ok(!existsSync(record.worktreePath), "the recreated folder is removed again");
		assert.ok(!registeredWorktrees(fixture.repo).includes(`worktree ${record.worktreePath}`));
		assert.equal(gitLine(fixture.repo, ["rev-parse", record.branch]), tip, "the child branch stays");
	});

	void it("anchors the worktree to the first launch entry and takes only the launch snapshot from a later one", () => {
		const worktree = {
			childId: "0123456789ab",
			recordsFolder: "/repo/.git/pi-subagents/0123456789ab",
			worktreePath: "/root/repo-1/0123456789ab",
			branch: "pi-subagents/writer/0123456789ab",
			snapshotCommit: "a".repeat(40),
			parentRoot: "/repo",
			relativeCwd: "",
			commonDir: "/repo/.git",
			root: "/root",
			repositoryRoot: "/repo",
		};

		const later = { ...worktree, worktreePath: "/repo", branch: "main", snapshotCommit: "b".repeat(40) };
		const launch = { version: 1, mode: "background" } as const;

		assert.deepEqual(mergeResumeInvocationMetadata({ ...launch, worktree }, { ...launch, worktree: later }).worktree, {
			...worktree,
			snapshotCommit: "b".repeat(40),
		});
		assert.equal(mergeResumeInvocationMetadata(launch, { ...launch, worktree: later }).worktree, undefined);
	});

	void it("refuses a stored worktree path whose ancestor now links outside the root", async () => {
		const fixture = startWriter();
		const first = await firstRun(fixture, CHANGE_TOP);
		const { record } = worktreeOf(first.running);
		const keyFolder = dirname(record.worktreePath);
		const outside = join(fixture.outer, "outside-root");
		mkdirSync(outside);
		assert.ok(!existsSync(keyFolder), "the run end removed the emptied repository folder");
		symlinkSync(outside, keyFolder);

		await assertResumeFails(fixture, first.running, /outside the worktree root/, record.worktreePath);
		assert.ok(!existsSync(join(outside, record.childId)), "nothing is created outside the root");
	});

	void it("refuses a stored relative cwd that leaves the worktree", async () => {
		const fixture = startWriter();
		const first = await firstRun(fixture, CHANGE_TOP);
		const { record } = worktreeOf(first.running);
		const text = readFileSync(first.running.sessionFile, "utf8");
		const broken = text.replace('"relativeCwd":"pkg/sub"', '"relativeCwd":"../../escape"');
		assert.notEqual(broken, text, "the fixture changes the stored relative cwd");
		writeFileSync(first.running.sessionFile, broken);

		await assertResumeFails(fixture, first.running, /leaves the child worktree/, "../../escape");
		assert.ok(!existsSync(join(record.worktreePath, "..", "..", "escape")), "no folder is created outside the child");
		assert.ok(!existsSync(record.worktreePath), "no worktree is created");
	});

	void it("refuses to recreate a missing folder while the child that ran in it still runs", async () => {
		const fixture = startWriter();
		const first = await firstRun(fixture, CHANGE_TOP);
		const { record, recordsFolder } = worktreeOf(first.running);
		gitOut(fixture.repo, [
			"worktree",
			"add",
			"--quiet",
			"--lock",
			"--reason",
			"pi-subagents",
			record.worktreePath,
			record.branch,
		]);
		renameSync(record.worktreePath, `${record.worktreePath}-moved`);
		await writeChildIdentity(recordsFolder, startSleeperGroup());
		const before = gitOut(fixture.repo, ["worktree", "list", "--porcelain"]);

		await assertResumeFails(fixture, first.running, /still runs or is not proven stopped/, record.worktreePath);
		assert.equal(gitOut(fixture.repo, ["worktree", "list", "--porcelain"]), before, "the registration is untouched");
		assert.ok(!existsSync(record.worktreePath));
	});

	void it("refuses a new launch snapshot while the child named by the existing record still runs", async () => {
		const fixture = startWriter();
		const child = startSleeperGroup();
		const running = await launchKept(fixture, ":", child);
		const { record, recordsFolder } = worktreeOf(running);
		renameSync(record.worktreePath, `${record.worktreePath}-moved`);
		gitOut(fixture.repo, ["worktree", "unlock", record.worktreePath]);
		gitOut(fixture.repo, ["worktree", "prune"]);
		gitOut(fixture.repo, ["branch", "-D", record.branch]);
		const recordFile = join(recordsFolder, "record.json");
		const recordBefore = readFileSync(recordFile, "utf8");
		const sidecarBefore = readWorktreeSidecar(running.sessionFile);

		await assertResumeFails(
			fixture,
			running,
			new RegExp(`still runs or is not proven stopped \\(PID ${child.pid}`),
			record.worktreePath,
		);
		assert.ok(!existsSync(record.worktreePath), "no folder is created");
		assert.equal(gitOut(fixture.repo, ["branch", "--list", record.branch]).trim(), "", "no branch is created");
		assert.equal(readFileSync(recordFile, "utf8"), recordBefore, "the record is untouched");
		assert.deepEqual(readWorktreeSidecar(running.sessionFile), sidecarBefore, "the sidecar is untouched");

		unlinkSync(join(recordsFolder, "child.json"));
		await assertResumeFails(fixture, running, /never recorded its process identity/, recordsFolder);
		assert.ok(!existsSync(record.worktreePath), "no folder is created");
	});

	void it("refuses a new launch snapshot while a child.json without a record names a live child", async () => {
		const fixture = startWriter();
		const first = await firstRun(fixture, ":");
		const { record, recordsFolder } = worktreeOf(first.running);
		assert.ok(!existsSync(recordsFolder), "the no-change run end removed the records folder");
		mkdirSync(recordsFolder);
		const child = startSleeperGroup();
		await writeChildIdentity(recordsFolder, child);

		await assertResumeFails(fixture, first.running, new RegExp(`still runs.*\\(PID ${child.pid}`), record.worktreePath);
		assert.equal(gitOut(fixture.repo, ["branch", "--list", record.branch]).trim(), "", "no branch is created");
		assert.ok(!existsSync(record.worktreePath), "no folder is created");
	});

	void it("refuses to recreate the folder when the record says captured but the child never recorded its identity", async () => {
		const fixture = startWriter();
		const first = await firstRun(fixture, CHANGE_TOP);
		const { record, recordsFolder } = worktreeOf(first.running);
		const tip = gitLine(fixture.repo, ["rev-parse", record.branch]);
		assert.equal((await readRecord(recordsFolder)).state, "captured");
		unlinkSync(join(recordsFolder, "child.json"));

		await assertResumeFails(fixture, first.running, /never recorded its process identity/, recordsFolder);
		assert.ok(!existsSync(record.worktreePath), "no folder is created");
		assert.ok(!registeredWorktrees(fixture.repo).includes(`worktree ${record.worktreePath}`), "nothing is registered");
		assert.equal(gitLine(fixture.repo, ["rev-parse", record.branch]), tip, "the branch is untouched");
	});

	void it("removes the checkout that a failing post-checkout hook left, keeping the branch", async () => {
		const fixture = startWriter();
		const first = await firstRun(fixture, CHANGE_TOP);
		const { record } = worktreeOf(first.running);
		const tip = gitLine(fixture.repo, ["rev-parse", record.branch]);
		const hook = join(fixture.repo, ".git", "hooks", "post-checkout");
		write(fixture.repo, ".git/hooks/post-checkout", "#!/bin/sh\nexit 1\n");
		chmodSync(hook, 0o755);

		await assertResumeFails(fixture, first.running, /worktree add/, record.worktreePath);
		assert.ok(!existsSync(record.worktreePath), "the hook's checkout is removed");
		assert.ok(!registeredWorktrees(fixture.repo).includes(`worktree ${record.worktreePath}`), "and its registration");
		assert.equal(gitLine(fixture.repo, ["rev-parse", record.branch]), tip, "the child branch stays");
	});

	void it("gives the recreated worktree back, keeping the branch, when the resume fails after preparation", async () => {
		const fixture = startWriter();
		const first = await firstRun(fixture, CHANGE_TOP);
		const { record, recordsFolder } = worktreeOf(first.running);
		const tip = gitLine(fixture.repo, ["rev-parse", record.branch]);
		const runtime = resumeRuntime(fixture);
		let recreated = false;
		runtime.getContextWindow = () => {
			recreated = existsSync(join(record.worktreePath, "top.txt"));

			throw new Error("context window lookup failed");
		};

		await assert.rejects(
			resumeSubagentSession(
				{
					requestedBy: "operator",
					hasUI: false,
					trustedProjectCwd: null,
					sessionFile: first.running.sessionFile,
					task: "Continue.",
				},
				runtime,
			),
			/context window lookup failed/,
		);

		assert.ok(recreated, "the failure came after the worktree was recreated");
		assert.ok(!existsSync(record.worktreePath), "the recreated folder is removed again");
		assert.ok(!registeredWorktrees(fixture.repo).includes(`worktree ${record.worktreePath}`));
		assert.equal(gitLine(fixture.repo, ["rev-parse", record.branch]), tip, "the child branch stays");
		assert.ok(!existsSync(join(recordsFolder, "claim")), "the claim is released");
		assert.equal(runtime.runningSubagents.size, 0, "no run is registered");
	});

	void it("keeps the recreated worktree locked and reports both errors when Git refuses to give it back", async () => {
		const fixture = startWriter();
		const first = await firstRun(fixture, CHANGE_TOP);
		const { record, recordsFolder } = worktreeOf(first.running);
		const tip = gitLine(fixture.repo, ["rev-parse", record.branch]);
		const runtime = resumeRuntime(fixture);
		runtime.getContextWindow = () => {
			write(record.worktreePath, "unsaved.txt", "work\n");

			throw new Error("context window lookup failed");
		};

		await assert.rejects(
			resumeSubagentSession(
				{
					requestedBy: "operator",
					hasUI: false,
					trustedProjectCwd: null,
					sessionFile: first.running.sessionFile,
					task: "Continue.",
				},
				runtime,
			),
			(error: Error) => {
				assert.match(error.message, /context window lookup failed/, "the original failure is named");
				assert.match(error.message, /giving the child worktree back also failed/);
				assert.match(error.message, /stays, locked/, "the refused cleanup is named");
				assert.ok(error.message.includes(record.worktreePath), error.message);

				return true;
			},
		);

		assert.equal(readFileSync(join(record.worktreePath, "unsaved.txt"), "utf8"), "work\n", "the file stays");
		assert.match(gitOut(fixture.repo, ["worktree", "list", "--porcelain"]), /locked pi-subagents/);
		assert.equal(gitLine(fixture.repo, ["rev-parse", record.branch]), tip, "the child branch stays");
		assert.ok(!existsSync(join(recordsFolder, "claim")), "the claim is released");
	});

	void it("keeps a hook's checkout locked and names both errors when Git refuses to remove it", async () => {
		const fixture = startWriter();
		const first = await firstRun(fixture, CHANGE_TOP);
		const { record, recordsFolder } = worktreeOf(first.running);
		const tip = gitLine(fixture.repo, ["rev-parse", record.branch]);
		write(fixture.repo, ".git/hooks/post-checkout", "#!/bin/sh\nprintf 'hook\\n' > hook-output.txt\nexit 1\n");
		chmodSync(join(fixture.repo, ".git", "hooks", "post-checkout"), 0o755);

		await assertResumeFails(
			fixture,
			first.running,
			/worktree add.*; removing the unused child worktree/s,
			"stays, locked",
		);

		assert.ok(existsSync(join(record.worktreePath, "hook-output.txt")), "the hook's untracked file stays");
		assert.match(gitOut(fixture.repo, ["worktree", "list", "--porcelain"]), /locked pi-subagents/);
		assert.equal(gitLine(fixture.repo, ["rev-parse", record.branch]), tip, "the child branch stays");
		assert.ok(!existsSync(join(recordsFolder, "claim")), "the claim is released");
	});

	void it("fails closed, before taking the claim, for stored paths that are not the child's", async () => {
		const fixture = startWriter();
		const first = await firstRun(fixture, CHANGE_TOP);
		const { record, recordsFolder } = worktreeOf(first.running);
		const sessionFile = first.running.sessionFile;

		await assertPrepareFails(
			fixture,
			sessionFile,
			{ recordsFolder: `${recordsFolder}-other` },
			"writer",
			/is not the folder of child/,
		);
		await assertPrepareFails(
			fixture,
			sessionFile,
			{ worktreePath: join(dirname(record.worktreePath), "ffffffffffff") },
			"writer",
			/is not the child's folder/,
		);

		assert.ok(!existsSync(join(recordsFolder, "claim")), "no claim is taken");
		assert.ok(!existsSync(record.worktreePath), "no folder is created");
	});

	void it("refuses a new launch snapshot under another agent's name or from another parent checkout", async () => {
		const fixture = startWriter();
		const first = await firstRun(fixture, ":");
		const { record, recordsFolder } = worktreeOf(first.running);
		const sessionFile = first.running.sessionFile;

		await assertPrepareFails(
			fixture,
			sessionFile,
			{},
			"reader",
			/the agent reader does not name the stored child branch/,
		);
		await assertPrepareFails(
			fixture,
			sessionFile,
			{ parentRoot: join(fixture.repo, "pkg") },
			"writer",
			/is no longer the checkout the child was launched from/,
		);

		assert.ok(!existsSync(recordsFolder), "the records folder the claim made is gone again");
		assert.ok(!existsSync(record.worktreePath), "no folder is created");
		assert.equal(gitOut(fixture.repo, ["branch", "--list", record.branch]).trim(), "", "no branch is created");
	});

	void it("fails, naming the folder, when another repository sits at the stored path", async () => {
		const fixture = startWriter();
		const first = await firstRun(fixture, CHANGE_TOP);
		const { record, recordsFolder } = worktreeOf(first.running);
		mkdirSync(record.worktreePath, { recursive: true });
		gitOut(record.worktreePath, ["init", "--quiet"]);
		await writeChildIdentity(recordsFolder, await reapedIdentity());

		await assertResumeFails(fixture, first.running, /it belongs to/, record.worktreePath);
		assert.ok(existsSync(join(record.worktreePath, ".git")), "the other repository stays");
	});
});
