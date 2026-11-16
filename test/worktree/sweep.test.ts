import { spawnSync } from "node:child_process";
import {
	chmodSync,
	existsSync,
	mkdirSync,
	readdirSync,
	readFileSync,
	realpathSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { basename, dirname } from "node:path";
import { after, describe, it } from "node:test";
import {
	childBranchName,
	childWorktreePath,
	describeCheckout,
	repositoryKey,
	rescueBranchName,
} from "../../src/worktree/paths.ts";
import {
	acquireClaim,
	type Claimant,
	readRecord,
	recordsFolder,
	writeChildIdentity,
	writeRecord,
	type WorktreeRecord,
} from "../../src/worktree/record.ts";
import { formatSweepNotice, type SweepNotice, sweepLeftoverWorktrees } from "../../src/worktree/sweep.ts";
import { createCommittedRepository, gitLine, gitOut, isolateGitForSuite } from "../support/git-repository.ts";
import {
	type FixtureIdentity,
	killFixtureGroups,
	reapedIdentity,
	startSleeperGroup,
} from "../support/process-fixtures.ts";
import { liveClaimant, readOwnerFile, writeRawClaim } from "../support/worktree-records.ts";
import { assert, createTestDir, join } from "../support/index.ts";

/**
 * The leftover sweep against
 * real repositories, real child worktrees, and fixture processes standing in
 * for children and claim holders.
 */

const AGENT = "writer";

const MANUAL_REMEDY = "only when no Pi session uses this repository";

interface Repository {
	outer: string;
	repo: string;
	commonDir: string;
	launch: string;
	/** The worktree root the sweep is told about through `PI_SUBAGENT_WORKTREE_DIR`. */
	root: string;
}

interface LeftoverChild {
	childId: string;
	branch: string;
	worktree: string;
	folder: string;
	record: WorktreeRecord;
}

interface LeftoverOptions {
	/** The identity in child.json: a reaped process by default; null writes no child.json. */
	identity?: FixtureIdentity | null;
	record?: Partial<WorktreeRecord>;
}

function startRepository(): Repository {
	const outer = realpathSync(createTestDir());
	const repo = createCommittedRepository(join(outer, "repo"), { "a.txt": "alpha\n" });

	const commonDir = join(repo, ".git");

	return { outer, repo, commonDir, launch: gitLine(repo, ["rev-parse", "HEAD"]), root: join(outer, "worktree-root") };
}

/** Where a launch puts the child's worktree: `<root>/<repository key>/<child id>`. */
function layoutPath(repository: Repository, childId: string): string {
	return childWorktreePath(repository.root, repositoryKey(repository.commonDir), childId);
}

/**
 * A child worktree as a launch leaves it, with an uncommitted edit: locked,
 * on its child branch at the launch commit, with record.json and, unless
 * told otherwise, the child.json of a process that has exited.
 */
async function leaveChild(
	repository: Repository,
	childId: string,
	options: LeftoverOptions = {},
): Promise<LeftoverChild> {
	const branch = childBranchName(AGENT, childId);
	const worktree = layoutPath(repository, childId);
	gitOut(repository.repo, [
		"worktree",
		"add",
		"--quiet",
		"--lock",
		"--reason",
		"pi-subagents",
		"-b",
		branch,
		worktree,
		repository.launch,
	]);
	writeFileSync(join(worktree, "a.txt"), `edited by ${childId}\n`);

	const folder = recordsFolder(repository.commonDir, childId);
	const record = childRecord(repository, childId, { worktreePath: worktree, ...options.record });

	await writeRecord(folder, record);
	const identity = options.identity === undefined ? await reapedIdentity() : options.identity;

	if (identity !== null) await writeChildIdentity(folder, identity);

	return { childId, branch, worktree, folder, record };
}

function childRecord(repository: Repository, childId: string, overrides: Partial<WorktreeRecord>): WorktreeRecord {
	return {
		childSessionId: `${childId}-session`,
		childId,
		agent: AGENT,
		branch: childBranchName(AGENT, childId),
		snapshotCommit: repository.launch,
		lastCaptureCommit: null,
		parentRoot: repository.repo,
		relativeCwd: "",
		worktreePath: layoutPath(repository, childId),
		owner: { kind: "session", sessionFile: join(repository.outer, "parent.jsonl") },
		state: "running",
		...overrides,
	};
}

function branchTip(repository: Repository, branch: string): string | undefined {
	const result = spawnSync("git", ["rev-parse", "--verify", "--quiet", `refs/heads/${branch}`], {
		cwd: repository.repo,
		encoding: "utf8",
	});

	return result.status === 0 ? result.stdout.trim() : undefined;
}

function isRegistered(repository: Repository, worktree: string): boolean {
	return gitOut(repository.repo, ["worktree", "list", "--porcelain"]).includes(`worktree ${worktree}\n`);
}

function sweep(repository: Repository, claimant: Claimant = liveClaimant()): Promise<SweepNotice | null> {
	return sweepLeftoverWorktrees({
		cwd: repository.repo,
		claimant: () => Promise.resolve(claimant),
		env: { PI_SUBAGENT_WORKTREE_DIR: repository.root },
	});
}

const NOTHING_TO_REPORT: SweepNotice = { saved: [], kept: [], deletedRecords: [], removedUnregistered: [] };

/** A child left untouched: folder, edit, lock, branch, and record as they were, and no claim left behind. */
async function assertUntouched(repository: Repository, child: LeftoverChild, label: string): Promise<void> {
	assert.equal(readFileSync(join(child.worktree, "a.txt"), "utf8"), `edited by ${child.childId}\n`, label);
	assert.equal(isRegistered(repository, child.worktree), true, label);
	assert.equal(branchTip(repository, child.branch), repository.launch, `${label}: the branch did not move`);
	assert.deepEqual(await readRecord(child.folder), child.record, label);
}

/** Delete Git's admin folder of the child's worktree, as a `git worktree remove` that fails halfway does. */
function loseRegistration(repository: Repository, child: LeftoverChild): void {
	rmSync(join(repository.commonDir, "worktrees", basename(child.worktree)), { recursive: true });
}

function write(root: string, relativePath: string, content: string): void {
	mkdirSync(dirname(join(root, relativePath)), { recursive: true });
	writeFileSync(join(root, relativePath), content);
}

function claimFree(child: LeftoverChild): boolean {
	return !existsSync(join(child.folder, "claim"));
}

/**
 * Run `run` with a `git` on PATH that logs each call's arguments, then runs
 * the real Git. Returns what `run` returned and the logged calls.
 */
async function recordGitCalls<T>(run: () => Promise<T>): Promise<{ result: T; calls: string[] }> {
	const realGit = spawnSync("sh", ["-c", "command -v git"], { encoding: "utf8" }).stdout.trim();
	const bin = join(createTestDir(), "bin");
	const log = join(bin, "calls.log");
	mkdirSync(bin);
	writeFileSync(log, "");
	writeFileSync(join(bin, "git"), `#!/bin/sh\nprintf '%s\\n' "$*" >> '${log}'\nexec '${realGit}' "$@"\n`);
	chmodSync(join(bin, "git"), 0o755);
	const savedPath = process.env.PATH;
	process.env.PATH = `${bin}:${savedPath ?? ""}`;

	try {
		const result = await run();

		return { result, calls: readFileSync(log, "utf8").split("\n").filter(Boolean) };
	} finally {
		process.env.PATH = savedPath;
	}
}

void describe("leftover worktree sweep", () => {
	isolateGitForSuite();
	after(killFixtureGroups);

	void it("returns null without running Git beyond describing the checkout when no records folder exists", async () => {
		const repository = startRepository();
		const outside = createTestDir();
		let claimantRequests = 0;

		const claimant = async (): Promise<Claimant> => {
			claimantRequests += 1;

			return liveClaimant();
		};

		for (const cwd of [repository.repo, outside]) {
			// oxlint-disable-next-line no-await-in-loop -- Each folder is one independent case.
			const described = await recordGitCalls(() => describeCheckout(cwd).catch(() => null));
			// oxlint-disable-next-line no-await-in-loop -- Each folder is one independent case.
			const swept = await recordGitCalls(() => sweepLeftoverWorktrees({ cwd, claimant }));

			assert.equal(swept.result, null, cwd);
			assert.ok(described.calls.length > 0, "the wrapper saw describeCheckout's calls");
			assert.deepEqual(swept.calls, described.calls, cwd);
		}

		assert.equal(claimantRequests, 0, "no claimant is needed when there is nothing to sweep");
	});

	// The sweep cannot act where Git refuses the repository; it must leave every child as it is.
	void it("skips a repository Git cannot read and leaves its children untouched", async () => {
		const repository = startRepository();
		const child = await leaveChild(repository, "c00000000009");
		const config = join(repository.commonDir, "config");
		const goodConfig = readFileSync(config, "utf8");
		writeFileSync(config, "[core\n");

		const notice = await sweepLeftoverWorktrees({ cwd: repository.repo, claimant: async () => liveClaimant() });

		writeFileSync(config, goodConfig);
		assert.equal(notice, null);
		await assertUntouched(repository, child, "unreadable repository");
		assert.ok(claimFree(child), "no claim is left behind");
	});

	// Transcript exports (src/runtime/transcript-export-lifetime.ts) are not worktree records: the sweep never removes them.
	void it("leaves transcript export files alone, even beside the worktree it removes", async () => {
		const repository = startRepository();
		const child = await leaveChild(repository, "c00000000010");
		const exportName = join("transcript-exports", "observer-1", "scout-c1-20261026T120000000Z-abcdef.jsonl");
		const besideWorktree = join(layoutPath(repository, child.childId), "..", exportName);
		const inRepository = join(repository.repo, ".pi-history", exportName);

		for (const path of [besideWorktree, inRepository]) {
			mkdirSync(join(path, ".."), { recursive: true });
			writeFileSync(path, '{"kind":"export"}\n');
		}

		const notice = await sweep(repository);

		assert.equal(notice?.saved[0]?.outcome, "removed");
		assert.equal(existsSync(child.worktree), false, "the sweep removed the child worktree");
		assert.deepEqual(
			[besideWorktree, inRepository].map((path) => readFileSync(path, "utf8")),
			['{"kind":"export"}\n', '{"kind":"export"}\n'],
		);
	});

	void it("captures a dead child, removes its worktree, names its branch, and records the capture", async () => {
		const repository = startRepository();
		const child = await leaveChild(repository, "c00000000001");

		const notice = await sweep(repository);

		assert.deepEqual(notice, {
			...NOTHING_TO_REPORT,
			saved: [{ childId: child.childId, branch: child.branch, worktreePath: child.worktree, outcome: "removed" }],
		});
		assert.equal(existsSync(child.worktree), false, "the worktree folder is removed");
		assert.equal(isRegistered(repository, child.worktree), false);
		const tip = branchTip(repository, child.branch);
		assert.ok(tip !== undefined && tip !== repository.launch, "the child branch holds the capture");
		assert.equal(gitOut(repository.repo, ["show", `${tip}:a.txt`]), "edited by c00000000001\n");
		assert.deepEqual(await readRecord(child.folder), { ...child.record, state: "captured", lastCaptureCommit: tip });
		assert.deepEqual(readdirSync(child.folder).toSorted(), ["child.json", "record.json"], "the claim is released");
		assert.match(formatSweepNotice(notice ?? NOTHING_TO_REPORT), new RegExp(child.branch));
		assert.equal(existsSync(dirname(child.worktree)), false, "the emptied repository folder is gone");
	});

	void it("keeps a child that may still be running and a child without a recorded identity", async () => {
		const repository = startRepository();
		const running = await leaveChild(repository, "c00000000002", { identity: startSleeperGroup() });
		const unknown = await leaveChild(repository, "c00000000003", { identity: null });

		const notice = await sweep(repository);

		assert.deepEqual(
			notice?.kept.map(({ childId, worktreePath }) => ({ childId, worktreePath })),
			[running, unknown].map(({ childId, worktree }) => ({ childId, worktreePath: worktree })),
		);
		assert.match(notice?.kept[0]?.reason ?? "", /child may still be running/);
		assert.match(notice?.kept[1]?.reason ?? "", /no process identity recorded/);
		assert.deepEqual([notice?.saved, notice?.deletedRecords], [[], []]);

		for (const child of [running, unknown]) {
			// oxlint-disable-next-line no-await-in-loop -- Each child is checked on its own.
			await assertUntouched(repository, child, child.childId);
			assert.equal(claimFree(child), true, child.childId);
		}
	});

	void it("lets two sessions sweeping one repository capture each child exactly once", async () => {
		const repository = startRepository();
		const children: LeftoverChild[] = [];

		for (const childId of ["c00000000011", "c00000000012", "c00000000013"]) {
			// oxlint-disable-next-line no-await-in-loop -- Git worktree registrations are made one at a time.
			children.push(await leaveChild(repository, childId));
		}

		const notices = await Promise.all([
			sweep(repository, liveClaimant("session-a")),
			sweep(repository, liveClaimant("session-b")),
		]);

		const saved = notices.flatMap((notice) => notice?.saved ?? []);

		assert.deepEqual(
			saved.map((item) => item.childId).toSorted(),
			children.map((child) => child.childId),
		);
		assert.deepEqual(
			notices.map((notice) => [notice?.kept, notice?.deletedRecords]),
			[
				[[], []],
				[[], []],
			],
		);

		for (const child of children) {
			const captures = gitLine(repository.repo, ["rev-list", "--count", `${repository.launch}..${child.branch}`]);

			assert.equal(captures, "1", `${child.childId} was captured once`);
			assert.equal(existsSync(child.worktree), false, child.childId);
			assert.equal(claimFree(child), true, child.childId);
		}

		assert.deepEqual(await sweep(repository), NOTHING_TO_REPORT, "a later sweep finds nothing to do");
	});

	void it("skips a child whose claim another live session holds, and captures it once the claim is free", async () => {
		const repository = startRepository();
		const child = await leaveChild(repository, "c00000000021");
		const held = await acquireClaim(child.folder, liveClaimant("other-session"));

		assert.deepEqual(await sweep(repository), NOTHING_TO_REPORT);
		await assertUntouched(repository, child, "while the claim is held");
		assert.deepEqual(readOwnerFile(child.folder), held.owner);

		await held.release();
		assert.equal((await sweep(repository))?.saved.length, 1);
		assert.equal(existsSync(child.worktree), false);
	});

	void it("leaves a child alone while its launch holds the claim, also before record.json exists", async () => {
		const repository = startRepository();
		const launching = await leaveChild(repository, "c00000000031", { record: { state: "launching" } });
		const launcher = startSleeperGroup();
		const held = await acquireClaim(launching.folder, { ...launcher, sessionId: "launching-session" });
		const early = recordsFolder(repository.commonDir, "c00000000032");
		const earlyHeld = await acquireClaim(early, { ...launcher, sessionId: "launching-session" });

		assert.deepEqual(await sweep(repository), NOTHING_TO_REPORT);
		await assertUntouched(repository, launching, "launching");
		assert.deepEqual(readOwnerFile(launching.folder), held.owner);
		assert.deepEqual(readdirSync(early), ["claim"]);
		assert.deepEqual(readOwnerFile(early), earlyHeld.owner);
	});

	void it("never removes a leftover takeover/ folder and lists the child with the reason", async () => {
		const repository = startRepository();
		const child = await leaveChild(repository, "c00000000041");
		const takeover = join(child.folder, "takeover");
		mkdirSync(takeover);

		const notice = await sweep(repository);

		assert.deepEqual(
			notice?.kept.map(({ childId, worktreePath }) => ({ childId, worktreePath })),
			[{ childId: child.childId, worktreePath: child.worktree }],
		);
		assert.ok(notice?.kept[0]?.reason.includes(takeover), notice?.kept[0]?.reason);
		assert.ok(notice?.kept[0]?.reason.includes(MANUAL_REMEDY), notice?.kept[0]?.reason);
		assert.deepEqual(readdirSync(child.folder).toSorted(), ["child.json", "record.json", "takeover"]);
		await assertUntouched(repository, child, "takeover");
	});

	void it("never touches a worktree without a record", async () => {
		const repository = startRepository();
		const recorded = await leaveChild(repository, "c00000000051");
		const unrecorded = join(repository.outer, "worktrees", "by-hand");
		gitOut(repository.repo, ["worktree", "add", "--quiet", "-b", "by-hand", unrecorded, repository.launch]);
		writeFileSync(join(unrecorded, "a.txt"), "edited by hand\n");

		const notice = await sweep(repository);

		assert.deepEqual(
			notice?.saved.map((item) => item.childId),
			[recorded.childId],
		);
		assert.equal(readFileSync(join(unrecorded, "a.txt"), "utf8"), "edited by hand\n");
		assert.equal(isRegistered(repository, unrecorded), true);
		assert.equal(branchTip(repository, "by-hand"), repository.launch);
	});

	void it("deletes a records folder whose worktree and branch are gone, and keeps one whose branch remains", async () => {
		const repository = startRepository();
		const gone = recordsFolder(repository.commonDir, "c00000000061");
		await writeRecord(gone, childRecord(repository, "c00000000061", { state: "captured" }));
		await writeChildIdentity(gone, await reapedIdentity());
		const handedBack = recordsFolder(repository.commonDir, "c00000000062");
		const handedBackRecord = childRecord(repository, "c00000000062", { state: "captured" });
		await writeRecord(handedBack, handedBackRecord);
		gitOut(repository.repo, ["branch", handedBackRecord.branch, repository.launch]);

		const notice = await sweep(repository);

		assert.deepEqual(notice, { ...NOTHING_TO_REPORT, deletedRecords: [gone] });
		assert.equal(existsSync(gone), false);
		assert.deepEqual(readdirSync(handedBack), ["record.json"], "a branch awaiting integration keeps its records");
		assert.deepEqual(await readRecord(handedBack), handedBackRecord);
	});

	void it("skips a child whose record names a VF run", async () => {
		const repository = startRepository();

		const child = await leaveChild(repository, "c00000000071", {
			record: { owner: { kind: "vf-run", runId: "run-1", runDir: join(repository.outer, "run-1") } },
		});

		assert.deepEqual(await sweep(repository), NOTHING_TO_REPORT);
		await assertUntouched(repository, child, "vf-run");
		assert.deepEqual(readdirSync(child.folder).toSorted(), ["child.json", "record.json"]);
	});

	void it("lists a malformed record, an unreadable claim, and a malformed child.json, deletes none, and sweeps on", async () => {
		const repository = startRepository();
		const malformed = recordsFolder(repository.commonDir, "c00000000081");
		mkdirSync(malformed, { recursive: true });
		writeFileSync(join(malformed, "record.json"), "{ torn");
		const unreadableClaim = await leaveChild(repository, "c00000000082");
		writeRawClaim(unreadableClaim.folder, undefined);
		const badIdentity = await leaveChild(repository, "c00000000083", { identity: null });
		writeFileSync(join(badIdentity.folder, "child.json"), "not json");
		const dead = await leaveChild(repository, "c00000000084");

		const notice = await sweep(repository);

		assert.deepEqual(
			notice?.kept.map(({ childId, worktreePath }) => ({ childId, worktreePath })),
			[
				{ childId: "c00000000081", worktreePath: malformed },
				{ childId: unreadableClaim.childId, worktreePath: unreadableClaim.worktree },
				{ childId: badIdentity.childId, worktreePath: badIdentity.worktree },
			],
		);
		const reasons = notice?.kept.map((item) => item.reason) ?? [];
		assert.ok(reasons[0]?.includes(join(malformed, "record.json")), reasons[0]);
		assert.ok(reasons[1]?.includes(join(unreadableClaim.folder, "claim")), reasons[1]);
		assert.ok(reasons[2]?.includes(join(badIdentity.folder, "child.json")), reasons[2]);
		assert.deepEqual(
			notice?.saved.map((item) => item.childId),
			[dead.childId],
		);
		assert.equal(readFileSync(join(malformed, "record.json"), "utf8"), "{ torn");
		assert.deepEqual(readdirSync(join(unreadableClaim.folder, "claim")), []);
		await assertUntouched(repository, unreadableClaim, "unreadable claim");
		await assertUntouched(repository, badIdentity, "malformed child.json");
		assert.equal(claimFree(badIdentity), true);
	});

	void it("saves a child that left its branch on a rescue branch once, and lists the kept folder afterwards", async () => {
		const repository = startRepository();
		const child = await leaveChild(repository, "c00000000091");
		gitOut(child.worktree, ["switch", "--quiet", "--detach"]);
		const rescue = rescueBranchName(AGENT, child.childId, 1);

		const first = await sweep(repository);

		assert.deepEqual(first, {
			...NOTHING_TO_REPORT,
			saved: [{ childId: child.childId, branch: rescue, worktreePath: child.worktree, outcome: "rescued" }],
		});
		assert.equal(readFileSync(join(child.worktree, "a.txt"), "utf8"), "edited by c00000000091\n");
		assert.equal(gitOut(repository.repo, ["show", `${rescue}:a.txt`]), "edited by c00000000091\n");
		assert.equal(branchTip(repository, child.branch), repository.launch, "the child branch did not move");
		assert.deepEqual(await readRecord(child.folder), { ...child.record, state: "captured" });

		const second = await sweep(repository);

		assert.deepEqual(
			second?.kept.map(({ childId, worktreePath }) => ({ childId, worktreePath })),
			[{ childId: child.childId, worktreePath: child.worktree }],
		);
		assert.deepEqual(second?.saved, []);
		assert.equal(branchTip(repository, rescueBranchName(AGENT, child.childId, 2)), undefined, "no second rescue");
	});

	void it("records the capture commit when the folder must stay, so the next sweep captures from it", async () => {
		const repository = startRepository();
		const child = await leaveChild(repository, "c00000000101");
		const nested = join(child.worktree, "nest");
		mkdirSync(nested);
		gitOut(nested, ["init", "--quiet", "--initial-branch=main"]);
		writeFileSync(join(nested, "n.txt"), "nested\n");
		gitOut(nested, ["add", "-A"]);
		gitOut(nested, ["commit", "--quiet", "--no-gpg-sign", "-m", "nested"]);

		const first = await sweep(repository);

		const tip = branchTip(repository, child.branch);
		assert.ok(
			tip !== undefined && tip !== repository.launch,
			`the capture is on the child branch: ${JSON.stringify(first)}`,
		);
		assert.deepEqual(
			first?.kept.map(({ childId, worktreePath }) => ({ childId, worktreePath })),
			[{ childId: child.childId, worktreePath: child.worktree }],
		);
		assert.match(first?.kept[0]?.reason ?? "", /nest/);
		assert.deepEqual(await readRecord(child.folder), { ...child.record, lastCaptureCommit: tip });

		const second = await sweep(repository);

		assert.match(second?.kept[0]?.reason ?? "", /nest/, "the retry fails for the same reason, not on the branch tip");
		assert.equal(branchTip(repository, child.branch), tip, "nothing new to capture");
		assert.equal(readFileSync(join(nested, "n.txt"), "utf8"), "nested\n");
	});

	void it("captures a child that committed on its branch, with and without uncommitted work on top", async () => {
		const repository = startRepository();
		const committedOnly = await leaveChild(repository, "c00000000111");
		gitOut(committedOnly.worktree, ["commit", "--quiet", "--no-gpg-sign", "-am", "child commit"]);
		const childCommit = branchTip(repository, committedOnly.branch);
		const committedPlus = await leaveChild(repository, "c00000000112");
		gitOut(committedPlus.worktree, ["commit", "--quiet", "--no-gpg-sign", "-am", "child commit"]);
		const childCommitPlus = branchTip(repository, committedPlus.branch);
		writeFileSync(join(committedPlus.worktree, "b.txt"), "uncommitted\n");

		const notice = await sweep(repository);

		assert.deepEqual(
			notice?.saved.map(({ childId, outcome }) => ({ childId, outcome })),
			[
				{ childId: committedOnly.childId, outcome: "removed" },
				{ childId: committedPlus.childId, outcome: "removed" },
			],
		);
		assert.deepEqual(notice?.kept, []);
		assert.equal(branchTip(repository, committedOnly.branch), childCommit, "nothing else to capture");
		assert.equal((await readRecord(committedOnly.folder)).lastCaptureCommit, childCommit);
		const capture = branchTip(repository, committedPlus.branch) ?? "";
		assert.equal(gitLine(repository.repo, ["rev-parse", `${capture}^`]), childCommitPlus);
		assert.equal(gitOut(repository.repo, ["show", `${capture}:b.txt`]), "uncommitted\n");
		assert.equal(gitOut(repository.repo, ["show", `${capture}:a.txt`]), "edited by c00000000112\n");
		assert.equal(existsSync(committedOnly.worktree), false);
		assert.equal(existsSync(committedPlus.worktree), false);
	});

	void it("never captures a record that names the main checkout, a subfolder, a link, a foreign worktree, or one outside the root", async () => {
		const childId = "c00000000121";
		const branch = childBranchName(AGENT, childId);

		/** Each case returns the recorded worktree path, the repositories it touches, and the files whose bytes must stay. */
		const cases: Array<{
			label: string;
			build: (repository: Repository) => { worktreePath?: string; repos: string[]; files: string[] };
		}> = [
			{
				label: "main checkout",
				build: (repository) => {
					gitOut(repository.repo, ["switch", "--quiet", "-c", branch]);
					writeFileSync(join(repository.repo, "a.txt"), "staged-only\n");
					gitOut(repository.repo, ["add", "a.txt"]);
					writeFileSync(join(repository.repo, "a.txt"), "working-copy\n");

					return { worktreePath: repository.repo, repos: [repository.repo], files: [join(repository.repo, "a.txt")] };
				},
			},
			{
				label: "subfolder of a worktree",
				build: (repository) => {
					const outerWorktree = join(layoutPath(repository, childId), "..");
					gitOut(repository.repo, ["worktree", "add", "--quiet", "-b", branch, outerWorktree, repository.launch]);
					mkdirSync(layoutPath(repository, childId));
					writeFileSync(join(layoutPath(repository, childId), "inner.txt"), "inner\n");
					writeFileSync(join(outerWorktree, "a.txt"), "edited\n");

					return { repos: [repository.repo, outerWorktree], files: [join(outerWorktree, "a.txt")] };
				},
			},
			{
				label: "link to a worktree",
				build: (repository) => {
					const elsewhere = join(repository.outer, "elsewhere");
					gitOut(repository.repo, ["worktree", "add", "--quiet", "-b", branch, elsewhere, repository.launch]);
					writeFileSync(join(elsewhere, "a.txt"), "edited\n");
					mkdirSync(join(layoutPath(repository, childId), ".."), { recursive: true });
					symlinkSync(elsewhere, layoutPath(repository, childId));

					return { repos: [repository.repo, elsewhere], files: [join(elsewhere, "a.txt")] };
				},
			},
			...["/", "/.", "//"].map((suffix) => ({
				label: `link to a checkout outside the root, spelled with "${suffix}"`,
				build: (repository: Repository) => {
					const elsewhere = join(repository.outer, "elsewhere");
					gitOut(repository.repo, ["worktree", "add", "--quiet", "-b", branch, elsewhere, repository.launch]);
					writeFileSync(join(elsewhere, "a.txt"), "staged-only\n");
					gitOut(elsewhere, ["add", "a.txt"]);
					writeFileSync(join(elsewhere, "a.txt"), "working-copy\n");
					mkdirSync(join(layoutPath(repository, childId), ".."), { recursive: true });
					symlinkSync(elsewhere, layoutPath(repository, childId));

					return {
						worktreePath: `${layoutPath(repository, childId)}${suffix}`,
						repos: [repository.repo, elsewhere],
						files: [join(elsewhere, "a.txt")],
					};
				},
			})),
			{
				label: "child worktree outside the worktree root",
				build: (repository) => {
					const outside = join(repository.outer, "outside-root", childId);
					gitOut(repository.repo, ["worktree", "add", "--quiet", "-b", branch, outside, repository.launch]);
					writeFileSync(join(outside, "a.txt"), "edited\n");

					return { worktreePath: outside, repos: [repository.repo, outside], files: [join(outside, "a.txt")] };
				},
			},
			{
				label: "another repository's worktree",
				build: (repository) => {
					const foreign = createCommittedRepository(join(repository.outer, "foreign"), { "a.txt": "foreign\n" });
					gitOut(foreign, ["worktree", "add", "--quiet", "-b", branch, layoutPath(repository, childId)]);
					writeFileSync(join(layoutPath(repository, childId), "a.txt"), "edited\n");

					return {
						repos: [repository.repo, foreign, layoutPath(repository, childId)],
						files: [join(layoutPath(repository, childId), "a.txt")],
					};
				},
			},
		];

		for (const { label, build } of cases) {
			const repository = startRepository();
			const built = build(repository);
			const { repos, files } = built;
			const worktreePath = built.worktreePath ?? layoutPath(repository, childId);
			const folder = recordsFolder(repository.commonDir, childId);
			// oxlint-disable-next-line no-await-in-loop -- Each target is one independent case.
			await writeRecord(folder, childRecord(repository, childId, { worktreePath }));
			// oxlint-disable-next-line no-await-in-loop -- Each target is one independent case.
			await writeChildIdentity(folder, await reapedIdentity());

			const state = (): string[] => [
				...repos.flatMap((repo) => [
					gitOut(repo, ["for-each-ref", "--format=%(refname) %(objectname)"]),
					gitOut(repo, ["worktree", "list", "--porcelain"]),
					readFileSync(join(gitLine(repo, ["rev-parse", "--absolute-git-dir"]), "index")).toString("base64"),
				]),
				...files.map((file) => readFileSync(file, "utf8")),
			];

			const before = state();
			// oxlint-disable-next-line no-await-in-loop -- Each target is one independent case.
			const notice = await sweep(repository);

			assert.deepEqual(notice?.saved, [], label);
			assert.deepEqual(
				notice?.kept.map((item) => item.childId),
				[childId],
				label,
			);
			assert.deepEqual(state(), before, `${label}: refs, registrations, index, and files are unchanged`);
		}
	});

	void it("rescues a detached child whose child branch was deleted, keeps the folder, and moves no other ref", async () => {
		const repository = startRepository();
		const child = await leaveChild(repository, "c00000000131");
		gitOut(child.worktree, ["switch", "--quiet", "--detach"]);
		gitOut(repository.repo, ["branch", "-D", child.branch]);
		const refs = (): string => gitOut(repository.repo, ["for-each-ref", "--format=%(refname) %(objectname)"]);
		const refsBefore = refs();
		const rescue = rescueBranchName(AGENT, child.childId, 1);

		const notice = await sweep(repository);

		assert.deepEqual(notice, {
			...NOTHING_TO_REPORT,
			saved: [{ childId: child.childId, branch: rescue, worktreePath: child.worktree, outcome: "rescued" }],
		});
		assert.equal(gitOut(repository.repo, ["show", `${rescue}:a.txt`]), "edited by c00000000131\n");
		assert.equal(readFileSync(join(child.worktree, "a.txt"), "utf8"), "edited by c00000000131\n");
		assert.equal(isRegistered(repository, child.worktree), true);
		assert.equal(
			refs(),
			[...refsBefore.split("\n").filter(Boolean), `refs/heads/${rescue} ${branchTip(repository, rescue) ?? ""}`]
				.toSorted()
				.map((line) => `${line}\n`)
				.join(""),
			"only the rescue branch is new",
		);
		assert.equal(branchTip(repository, child.branch), undefined, "the child branch is not recreated");
	});

	void it("never acts on another child through a records folder whose record names that child", async () => {
		const repository = startRepository();
		const other = await leaveChild(repository, "c00000000142", { identity: startSleeperGroup() });
		const otherHolder = startSleeperGroup();
		const otherClaim = await acquireClaim(other.folder, { ...otherHolder, sessionId: "other-session" });
		const impostor = recordsFolder(repository.commonDir, "c00000000141");
		await writeRecord(impostor, other.record);
		await writeChildIdentity(impostor, await reapedIdentity());

		const notice = await sweep(repository);

		assert.deepEqual(
			notice?.kept.map(({ childId, worktreePath }) => ({ childId, worktreePath })),
			[{ childId: "c00000000141", worktreePath: other.worktree }],
		);
		assert.ok(notice?.kept[0]?.reason.includes("names child c00000000142"), notice?.kept[0]?.reason);
		assert.deepEqual(notice?.saved, []);
		await assertUntouched(repository, other, "the named child");
		assert.deepEqual(readOwnerFile(other.folder), otherClaim.owner, "the named child's claim is untouched");
		assert.deepEqual(
			readdirSync(impostor).toSorted(),
			["child.json", "record.json"],
			"the folder's own claim is released",
		);
	});

	// A process that writes into the folder while `git worktree remove` runs makes Git delete its registration but not the folder.
	void it("deletes a worktree Git lost track of when its branch holds all its content except ignored files", async () => {
		const repository = startRepository();
		writeFileSync(join(repository.commonDir, "info", "exclude"), "*.log\n");
		const child = await leaveChild(repository, "c00000000031");
		gitOut(child.worktree, ["commit", "--quiet", "--no-gpg-sign", "-am", "child work"]);
		const tip = gitLine(child.worktree, ["rev-parse", "HEAD"]);
		writeFileSync(join(child.worktree, "debug.log"), "ignored, disposable\n");
		// The failed removal had deleted some files already; the branch still holds them.
		rmSync(join(child.worktree, "a.txt"));
		loseRegistration(repository, child);

		const notice = await sweep(repository);

		assert.deepEqual(notice, {
			...NOTHING_TO_REPORT,
			removedUnregistered: [{ childId: child.childId, branch: child.branch, worktreePath: child.worktree }],
		});
		assert.equal(existsSync(child.worktree), false, "the folder is gone");
		assert.equal(branchTip(repository, child.branch), tip, "the branch did not move");
		assert.equal(existsSync(dirname(child.worktree)), false, "the emptied repository folder is gone");
		assert.ok(claimFree(child), "the claim is released");
		assert.match(formatSweepNotice(notice ?? NOTHING_TO_REPORT), /Git had lost track of it/);
	});

	// Without its .git file, nothing shows that the folder at the recorded path is still the child's worktree.
	void it("never deletes a folder without a .git file at a recorded worktree path", async () => {
		const repository = startRepository();
		writeFileSync(join(repository.commonDir, "info", "exclude"), "*.log\n");
		const child = await leaveChild(repository, "c00000000032");
		gitOut(child.worktree, ["commit", "--quiet", "--no-gpg-sign", "-am", "child work"]);
		loseRegistration(repository, child);
		rmSync(join(child.worktree, ".git"));
		writeFileSync(join(child.worktree, "data.log"), "someone else's data\n");

		const notice = await sweep(repository);

		assert.deepEqual(notice?.removedUnregistered, []);
		assert.deepEqual(
			notice?.kept.map(({ childId }) => childId),
			[child.childId],
		);
		assert.equal(readFileSync(join(child.worktree, "data.log"), "utf8"), "someone else's data\n");
	});

	void it("keeps a worktree Git lost track of while it holds content its branch lacks", async () => {
		const repository = startRepository();
		const child = await leaveChild(repository, "c00000000033");
		write(child.worktree, "new/notes.txt", "unsaved\n");
		loseRegistration(repository, child);

		const notice = await sweep(repository);

		assert.deepEqual(
			notice?.kept.map(({ childId, worktreePath }) => ({ childId, worktreePath })),
			[{ childId: child.childId, worktreePath: child.worktree }],
		);
		assert.match(notice?.kept[0]?.reason ?? "", /Git lost track of the worktree .*lacks: a\.txt, new\/notes\.txt; /);
		assert.equal(readFileSync(join(child.worktree, "a.txt"), "utf8"), `edited by ${child.childId}\n`);
		assert.equal(readFileSync(join(child.worktree, "new", "notes.txt"), "utf8"), "unsaved\n");
		assert.equal(branchTip(repository, child.branch), repository.launch, "the branch did not move");
		assert.ok(claimFree(child), "the claim is released");
	});

	// Earlier versions removed only the child folders and left `<root>/<repository key>` behind, empty.
	void it("removes this repository's empty worktree folder, also when no child is left to sweep", async () => {
		const repository = startRepository();
		const repositoryFolder = dirname(layoutPath(repository, "c00000000034"));
		mkdirSync(repositoryFolder, { recursive: true });
		mkdirSync(join(repository.commonDir, "pi-subagents"));

		assert.deepEqual(await sweep(repository), NOTHING_TO_REPORT);
		assert.equal(existsSync(repositoryFolder), false);
		assert.equal(existsSync(repository.root), true, "the worktree root itself stays");
	});

	void it("formats one line per saved branch, removed lost folder, kept folder, and deleted records folder", () => {
		const text = formatSweepNotice({
			saved: [
				{ childId: "c1", branch: "pi-subagents/writer/c1", worktreePath: "/w/c1", outcome: "removed" },
				{ childId: "c2", branch: "pi-subagents/writer/c2-rescue-1", worktreePath: "/w/c2", outcome: "rescued" },
			],
			kept: [{ childId: "c3", worktreePath: "/w/c3", reason: "the child may still be running" }],
			deletedRecords: ["/repo/.git/pi-subagents/c4"],
			removedUnregistered: [{ childId: "c5", branch: "pi-subagents/writer/c5", worktreePath: "/w/c5" }],
		});

		const lines = text.split("\n");

		assert.equal(lines.length, 5, text);
		assert.match(lines[0] ?? "", /pi-subagents\/writer\/c1.*\/w\/c1/);
		assert.match(lines[1] ?? "", /pi-subagents\/writer\/c2-rescue-1.*\/w\/c2/);
		assert.match(lines[2] ?? "", /^Removed .*\/w\/c5.*pi-subagents\/writer\/c5/);
		assert.match(lines[3] ?? "", /\/w\/c3.*the child may still be running/);
		assert.match(lines[4] ?? "", /\/repo\/\.git\/pi-subagents\/c4/);
	});
});
