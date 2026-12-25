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
import * as fc from "fast-check";
import { childBranchName, childWorktreePath, describeCheckout, repositoryKey, rescueBranchName } from "../../paths.ts";
import { acquireClaim, type Claimant } from "../../claim.ts";
import { readRecord, writeChildIdentity, writeRecord, type WorktreeRecord } from "../../record.ts";
import { recordsFolder } from "../../record-files.ts";
import { formatSweepNotice, type SweepNotice, sweepLeftoverWorktrees } from "../sweep.ts";
import {
	createCommittedRepository,
	gitLine,
	gitOut,
	isolateGitForSuite,
} from "../../../../test/support/git-repository.ts";
import {
	type FixtureIdentity,
	killFixtureGroups,
	reapedIdentity,
	startSleeperGroup,
} from "../../../../test/support/process-groups.ts";
import { liveClaimant, readOwnerFile, writeRawClaim } from "../../../../test/support/worktree-records.ts";
import { assert, createTestDir, join } from "../../../../test/support/index.ts";

const AGENT = "writer";

const MANUAL_REMEDY = "only when no Pi session uses this repository";

interface Repository {
	outer: string;
	repo: string;
	commonDir: string;
	launch: string;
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
	identity?: FixtureIdentity | null;
	record?: Partial<WorktreeRecord>;
}

function startRepository() {
	const outer = realpathSync(createTestDir());
	const repo = createCommittedRepository(join(outer, "repo"), { "a.txt": "alpha\n" });

	const commonDir = join(repo, ".git");

	return { outer, repo, commonDir, launch: gitLine(repo, ["rev-parse", "HEAD"]), root: join(outer, "worktree-root") };
}

function layoutPath(repository: Repository, childId: string) {
	return childWorktreePath(repository.root, repositoryKey(repository.commonDir), childId);
}

async function leaveChild(repository: Repository, childId: string, options: LeftoverOptions = {}) {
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

function childRecord(repository: Repository, childId: string, overrides: Partial<WorktreeRecord>) {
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
	} satisfies WorktreeRecord;
}

function branchTip(repository: Repository, branch: string) {
	const result = spawnSync("git", ["rev-parse", "--verify", "--quiet", `refs/heads/${branch}`], {
		cwd: repository.repo,
		encoding: "utf8",
	});

	return result.status === 0 ? result.stdout.trim() : undefined;
}

function isRegistered(repository: Repository, worktree: string) {
	return gitOut(repository.repo, ["worktree", "list", "--porcelain"]).includes(`worktree ${worktree}\n`);
}

function sweep(repository: Repository, claimant: Claimant = liveClaimant()) {
	process.env.PI_SUBAGENT_WORKTREE_DIR = repository.root;

	return sweepLeftoverWorktrees({
		cwd: repository.repo,
		claimant: () => Promise.resolve(claimant),
	});
}

const NOTHING_TO_REPORT: SweepNotice = {
	saved: [],
	kept: [],
	removedUnregistered: [],
	unfinishedRemovals: [],
};

async function assertUntouched(repository: Repository, child: LeftoverChild, label: string) {
	assert.equal(readFileSync(join(child.worktree, "a.txt"), "utf8"), `edited by ${child.childId}\n`, label);
	assert.equal(isRegistered(repository, child.worktree), true, label);
	assert.equal(branchTip(repository, child.branch), repository.launch, `${label}: the branch did not move`);
	assert.deepEqual(await readRecord(child.folder), child.record, label);
}

function loseRegistration(repository: Repository, child: LeftoverChild) {
	rmSync(join(repository.commonDir, "worktrees", basename(child.worktree)), { recursive: true });
}

function write(root: string, relativePath: string, content: string) {
	mkdirSync(dirname(join(root, relativePath)), { recursive: true });
	writeFileSync(join(root, relativePath), content);
}

function claimFree(child: LeftoverChild) {
	return !existsSync(join(child.folder, "claim"));
}

async function recordGitCalls<T>(run: () => Promise<T>) {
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

		const claimant = async () => {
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

	void it("leaves transcript export files alone, even beside the worktree it removes", async () => {
		const repository = startRepository();
		const child = await leaveChild(repository, "c00000000010");
		const exportName = join("transcript-exports", "observer-1", "scout-c1-20261026T120000000Z-abcdef.jsonl");
		const besideWorktree = join(layoutPath(repository, child.childId), "..", exportName);
		mkdirSync(join(besideWorktree, ".."), { recursive: true });
		writeFileSync(besideWorktree, '{"kind":"export"}\n');

		const notice = await sweep(repository);

		assert.equal(notice?.saved[0]?.outcome, "removed");
		assert.equal(existsSync(child.worktree), false, "the sweep removed the child worktree");
		assert.equal(readFileSync(besideWorktree, "utf8"), '{"kind":"export"}\n');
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
		assert.match(formatSweepNotice(notice ?? NOTHING_TO_REPORT)[0]?.message ?? "", new RegExp(child.branch));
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
		assert.deepEqual(notice?.saved, []);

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
			notices.map((notice) => notice?.kept),
			[[], []],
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

	void it("deletes a records folder whose worktree and branch are gone without a notice, since that cleanup is routine, and keeps one whose branch remains", async () => {
		const repository = startRepository();
		const gone = recordsFolder(repository.commonDir, "c00000000061");
		await writeRecord(gone, childRecord(repository, "c00000000061", { state: "captured" }));
		await writeChildIdentity(gone, await reapedIdentity());
		const handedBack = recordsFolder(repository.commonDir, "c00000000062");
		const handedBackRecord = childRecord(repository, "c00000000062", { state: "captured" });
		await writeRecord(handedBack, handedBackRecord);
		gitOut(repository.repo, ["branch", handedBackRecord.branch, repository.launch]);

		const notice = await sweep(repository);

		assert.deepEqual(notice, NOTHING_TO_REPORT);
		assert.deepEqual(formatSweepNotice(notice ?? NOTHING_TO_REPORT), [], "startup shows nothing");
		assert.equal(existsSync(gone), false);
		assert.deepEqual(readdirSync(handedBack), ["record.json"], "a branch awaiting integration keeps its records");
		assert.deepEqual(await readRecord(handedBack), handedBackRecord);
	});

	void it("deletes an empty records folder without a notice instead of warning at every start", async () => {
		const repository = startRepository();
		const empty = recordsFolder(repository.commonDir, "c00000000063");
		mkdirSync(empty, { recursive: true });

		assert.deepEqual(await sweep(repository), NOTHING_TO_REPORT);
		assert.equal(existsSync(empty), false);
	});

	void it("does not recreate a records folder that a concurrent sweep deleted after this sweep listed it (the claimant request is that gap)", async () => {
		const repository = startRepository();
		const folder = recordsFolder(repository.commonDir, "c00000000064");
		await writeRecord(folder, childRecord(repository, "c00000000064", { state: "captured" }));

		process.env.PI_SUBAGENT_WORKTREE_DIR = repository.root;

		const late = sweepLeftoverWorktrees({
			cwd: repository.repo,
			claimant: async () => {
				assert.deepEqual(await sweep(repository, liveClaimant("first")), NOTHING_TO_REPORT);

				return liveClaimant("second");
			},
		});

		assert.deepEqual(await late, NOTHING_TO_REPORT);
		assert.equal(existsSync(folder), false);
	});

	void it("lists a records folder that holds only a dead launcher's claim at every sweep and never takes the claim, which is the only evidence of the launch", async () => {
		const repository = startRepository();
		const folder = recordsFolder(repository.commonDir, "c00000000065");
		const dead = await acquireClaim(folder, { ...(await reapedIdentity()), sessionId: "dead-launcher" });

		for (const round of ["first", "second"]) {
			// oxlint-disable-next-line no-await-in-loop -- the second sweep must see what the first left
			const notice = await sweep(repository);

			assert.deepEqual(
				notice?.kept.map((item) => item.childId),
				["c00000000065"],
				round,
			);
			assert.match(notice?.kept[0]?.reason ?? "", /stopped before it wrote record\.json/);
			assert.match(notice?.kept[0]?.reason ?? "", /git worktree list/);
			assert.deepEqual(readOwnerFile(folder), dead.owner, `${round}: the dead launcher's claim stays`);
		}
	});

	void it("lists a moved records folder it cannot delete and still sweeps every child", async () => {
		const repository = startRepository();
		const stuck = join(repository.commonDir, "pi-subagents-removed", `c00000000068.${"d".repeat(32)}`);
		mkdirSync(stuck, { recursive: true });
		writeFileSync(join(stuck, "notes.txt"), "not ours\n");
		const child = await leaveChild(repository, "c00000000069");

		const notice = await sweep(repository);

		assert.deepEqual(
			notice?.unfinishedRemovals.map((item) => item.path),
			[stuck],
		);
		assert.deepEqual(
			notice?.saved.map((item) => item.childId),
			[child.childId],
		);
		assert.equal(readFileSync(join(stuck, "notes.txt"), "utf8"), "not ours\n");
	});

	void it("finishes deleting a moved records folder that a claim attempt was still writing into, at the next sweep", async () => {
		const repository = startRepository();
		const removed = join(repository.commonDir, "pi-subagents-removed");
		const leftover = join(removed, `c00000000066.${"a".repeat(32)}`);
		const inFlight = join(leftover, `claim.${"b".repeat(32)}.tmp`);
		mkdirSync(inFlight, { recursive: true });
		writeFileSync(join(inFlight, "owner.json"), "{}\n");
		writeFileSync(join(leftover, "record.json"), "{}\n");
		mkdirSync(join(repository.commonDir, "pi-subagents"));

		assert.deepEqual(await sweep(repository), NOTHING_TO_REPORT);
		assert.deepEqual(readdirSync(removed), []);
	});

	void it("leaves only the records a branch still needs and keeps nothing, whatever records two to four concurrent sweeps start from", async () => {
		const kinds = fc.array(fc.constantFrom("gone", "empty", "branch"), { maxLength: 6 });

		await fc.assert(
			fc.asyncProperty(kinds, fc.integer({ min: 2, max: 4 }), async (startingRecords, sweeps) => {
				const repository = startRepository();
				const keptChildIds: string[] = [];
				const deletedFolders: string[] = [];

				for (const [index, kind] of startingRecords.entries()) {
					const childId = `c2${String(index).padStart(10, "0")}`;
					const folder = recordsFolder(repository.commonDir, childId);

					if (kind === "empty") {
						mkdirSync(folder, { recursive: true });
						continue;
					}

					const record = childRecord(repository, childId, { state: "captured" });
					// oxlint-disable-next-line no-await-in-loop -- fixture setup, one folder at a time
					await writeRecord(folder, record);

					if (kind === "branch") {
						gitOut(repository.repo, ["branch", record.branch, repository.launch]);
						keptChildIds.push(childId);
					} else {
						deletedFolders.push(folder);
					}
				}

				mkdirSync(join(repository.commonDir, "pi-subagents"), { recursive: true });

				const notices = await Promise.all(
					Array.from({ length: sweeps }, (_, index) => sweep(repository, liveClaimant(`sweep-${index}`))),
				);

				assert.deepEqual(
					notices.flatMap((notice) => notice?.kept ?? []),
					[],
				);
				assert.deepEqual(
					notices.flatMap((notice) => (notice === null ? [] : formatSweepNotice(notice))),
					[],
					"routine deletions show nothing",
				);
				assert.deepEqual(
					deletedFolders.filter((folder) => existsSync(folder)),
					[],
				);
				assert.deepEqual(readdirSync(join(repository.commonDir, "pi-subagents")).toSorted(), keptChildIds);

				await sweep(repository);
				const removed = join(repository.commonDir, "pi-subagents-removed");
				assert.deepEqual(
					existsSync(removed) ? readdirSync(removed) : [],
					[],
					"the next sweep deletes every moved folder",
				);
			}),
		);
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

	void it("saves a child that left its branch on a rescue branch once, and keeps the folder silently afterwards", async () => {
		const repository = startRepository();
		const child = await leaveChild(repository, "c00000000091");
		gitOut(child.worktree, ["switch", "--quiet", "--detach"]);
		const rescue = rescueBranchName(childBranchName(AGENT, child.childId), 1);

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

		assert.deepEqual(second, NOTHING_TO_REPORT);
		assert.equal(readFileSync(join(child.worktree, "a.txt"), "utf8"), "edited by c00000000091\n", "the folder stays");
		assert.equal(isRegistered(repository, child.worktree), true);
		assert.deepEqual(await readRecord(child.folder), { ...child.record, state: "captured" }, "resume keeps its record");
		assert.equal(
			branchTip(repository, rescueBranchName(childBranchName(AGENT, child.childId), 2)),
			undefined,
			"no second rescue",
		);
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

			const state = () => [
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
		const refs = () => gitOut(repository.repo, ["for-each-ref", "--format=%(refname) %(objectname)"]);
		const refsBefore = refs();
		const rescue = rescueBranchName(childBranchName(AGENT, child.childId), 1);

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

	void it("deletes a worktree Git lost track of when its branch holds all its content except ignored files", async () => {
		const repository = startRepository();
		writeFileSync(join(repository.commonDir, "info", "exclude"), "*.log\n");
		const child = await leaveChild(repository, "c00000000031");
		gitOut(child.worktree, ["commit", "--quiet", "--no-gpg-sign", "-am", "child work"]);
		const tip = gitLine(child.worktree, ["rev-parse", "HEAD"]);
		writeFileSync(join(child.worktree, "debug.log"), "ignored, disposable\n");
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
		assert.match(formatSweepNotice(notice ?? NOTHING_TO_REPORT)[0]?.message ?? "", /Git had lost track of it/);
	});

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

	void it("removes this repository's empty worktree folder, also when no child is left to sweep", async () => {
		const repository = startRepository();
		const repositoryFolder = dirname(layoutPath(repository, "c00000000034"));
		mkdirSync(repositoryFolder, { recursive: true });
		mkdirSync(join(repository.commonDir, "pi-subagents"));

		assert.deepEqual(await sweep(repository), NOTHING_TO_REPORT);
		assert.equal(existsSync(repositoryFolder), false);
		assert.equal(existsSync(repository.root), true, "the worktree root itself stays");
	});

	void it("formats kept folders as one warning and saved and removed items as a separate info notice, so cleanup lines raise no warning", () => {
		const notices = formatSweepNotice({
			saved: [
				{ childId: "c1", branch: "pi-subagents/writer/c1", worktreePath: "/w/c1", outcome: "removed" },
				{ childId: "c2", branch: "pi-subagents/writer/c2-rescue-1", worktreePath: "/w/c2", outcome: "rescued" },
			],
			kept: [{ childId: "c3", worktreePath: "/w/c3", reason: "the child may still be running" }],
			removedUnregistered: [{ childId: "c5", branch: "pi-subagents/writer/c5", worktreePath: "/w/c5" }],
			unfinishedRemovals: [{ path: "/repo/.git/pi-subagents-removed/c6.x", reason: "it holds foreign files" }],
		});

		assert.deepEqual(
			notices.map((notice) => notice.level),
			["warning", "info"],
		);
		const warning = notices[0]?.message.split("\n") ?? [];
		const info = notices[1]?.message.split("\n") ?? [];

		assert.equal(warning.length, 2, notices[0]?.message);
		assert.match(warning[0] ?? "", /\/w\/c3.*the child may still be running/);
		assert.match(warning[1] ?? "", /pi-subagents-removed\/c6\.x.*it holds foreign files/);
		assert.equal(info.length, 3, notices[1]?.message);
		assert.match(info[0] ?? "", /pi-subagents\/writer\/c1.*\/w\/c1/);
		assert.match(info[1] ?? "", /pi-subagents\/writer\/c2-rescue-1.*\/w\/c2/);
		assert.match(info[2] ?? "", /^Removed .*\/w\/c5.*pi-subagents\/writer\/c5/);
		assert.deepEqual(formatSweepNotice(NOTHING_TO_REPORT), []);
	});
});
