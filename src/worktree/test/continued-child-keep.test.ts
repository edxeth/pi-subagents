import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { appendFileSync, existsSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { basename } from "node:path";
import { after, describe, it } from "node:test";
import * as fc from "fast-check";
import { captureWorktree } from "../capture.ts";
import { readBranchTip } from "../git.ts";
import { keptForContinuedChildrenReason, recordContinuedChild } from "../keep-marker.ts";
import { childBranchName, childWorktreePath, repositoryKey } from "../paths.ts";
import { recordsFolder, writeChildIdentity, writeRecord } from "../record.ts";
import { sweepLeftoverWorktrees } from "../sweep.ts";
import {
	createCommittedRepository,
	gitLine,
	gitOut,
	isolateGitForSuite,
} from "../../../test/support/git-repository.ts";
import { killFixtureGroups, reapedIdentity } from "../../../test/support/process-groups.ts";
import { liveClaimant } from "../../../test/support/worktree-records.ts";
import { assert, createTestDir, join } from "../../../test/support/index.ts";

const AGENT = "writer";

const CHILD_ID = "c0ffee123456";

interface Leftover {
	repo: string;
	commonDir: string;
	root: string;
	worktree: string;
	branch: string;
	folder: string;
	launch: string;
}

function assertUntouched(leftover: Leftover, label: string) {
	assert.ok(existsSync(leftover.worktree), `${label}: the folder stays`);
	assert.equal(
		gitLine(leftover.repo, ["rev-parse", leftover.branch]),
		leftover.launch,
		`${label}: the branch did not move`,
	);
	assert.equal(gitOut(leftover.worktree, ["show", ":a.txt"]), "staged version\n", `${label}: the index is untouched`);
}

async function leaveStoppedChild(flagged: boolean) {
	const outer = realpathSync(createTestDir());
	const repo = createCommittedRepository(join(outer, "repo"), { "a.txt": "alpha\n" });
	const commonDir = join(repo, ".git");
	const root = join(outer, "worktree-root");
	const branch = childBranchName(AGENT, CHILD_ID);
	const worktree = childWorktreePath(root, repositoryKey(commonDir), CHILD_ID);
	const launch = gitLine(repo, ["rev-parse", "HEAD"]);
	gitOut(repo, ["worktree", "add", "--quiet", "--lock", "--reason", "pi-subagents", "-b", branch, worktree, launch]);
	const folder = recordsFolder(commonDir, CHILD_ID);
	await writeRecord(folder, {
		childSessionId: `${CHILD_ID}-session`,
		childId: CHILD_ID,
		agent: AGENT,
		branch,
		snapshotCommit: launch,
		lastCaptureCommit: null,
		parentRoot: repo,
		relativeCwd: "",
		worktreePath: worktree,
		owner: { kind: "session", sessionFile: join(outer, "parent.jsonl") },
		state: "stopping",
	});
	await writeChildIdentity(folder, await reapedIdentity());

	if (flagged) await recordContinuedChild(folder, { name: "k-grand", cwd: worktree });

	writeFileSync(join(worktree, "a.txt"), "staged version\n");
	gitOut(worktree, ["add", "a.txt"]);
	writeFileSync(join(worktree, "a.txt"), "later unstaged version\n");

	return { repo, commonDir, root, worktree, branch, folder, launch } satisfies Leftover;
}

function sweep(leftover: Leftover) {
	return sweepLeftoverWorktrees({
		cwd: leftover.repo,
		claimant: () => Promise.resolve(liveClaimant()),
		env: { PI_SUBAGENT_WORKTREE_DIR: leftover.root },
	});
}

async function captureAtRunEnd(leftover: Leftover) {
	return captureWorktree({
		worktreePath: leftover.worktree,
		branch: leftover.branch,
		expectedTip: await readBranchTip(leftover.commonDir, leftover.branch),
		agent: AGENT,
		childId: CHILD_ID,
		commonDir: leftover.commonDir,
	});
}

const SURVIVOR = `const fs = require("node:fs");
const fd = fs.openSync("a.txt", "a");
process.stdout.write("ready\\n");
process.stdin.once("data", () => { fs.writeSync(fd, "written after the sweep\\n"); fs.fsyncSync(fd); process.stdout.write("written\\n"); });`;

void describe("a worktree kept for a subagent that continues after its child", () => {
	isolateGitForSuite();
	after(killFixtureGroups);

	void it("is kept by the leftover sweep after the child is proven stopped, so a later write of the subagent is not lost", async () => {
		const leftover = await leaveStoppedChild(true);

		const survivor = spawn(process.execPath, ["-e", SURVIVOR], {
			cwd: leftover.worktree,
			stdio: ["pipe", "pipe", "ignore"],
		});

		try {
			await once(survivor.stdout, "data");

			const notice = await sweep(leftover);

			const written = once(survivor.stdout, "data");
			survivor.stdin.write("go");
			await written;
			assert.ok(existsSync(leftover.worktree), JSON.stringify(notice));
			assert.match(readFileSync(join(leftover.worktree, "a.txt"), "utf8"), /written after the sweep/);
			assert.equal(notice?.saved.length, 0, JSON.stringify(notice));
			assert.match(notice?.kept[0]?.reason ?? "", /parent-close-policy: continue/);
			assert.ok(notice?.kept[0]?.reason.includes(`git worktree remove '${leftover.worktree}'`), JSON.stringify(notice));
			assertUntouched(leftover, "after the sweep");
		} finally {
			survivor.kill("SIGKILL");
		}
	});

	void it("is kept by the leftover sweep also after Git lost track of it", async () => {
		const leftover = await leaveStoppedChild(true);
		rmSync(join(leftover.commonDir, "worktrees", basename(leftover.worktree)), { recursive: true });

		const notice = await sweep(leftover);

		assert.ok(existsSync(leftover.worktree), JSON.stringify(notice));
		assert.equal(notice?.removedUnregistered.length, 0, JSON.stringify(notice));
		assert.match(notice?.kept[0]?.reason ?? "", /nothing was captured.*parent-close-policy: continue/);
	});

	void it("is captured by nobody: a run-end capture leaves the branch and the staged-only change alone", async () => {
		const leftover = await leaveStoppedChild(true);

		const outcome = await captureAtRunEnd(leftover);

		assert.equal(outcome.kind, "kept");
		assertUntouched(leftover, "after the capture");
	});

	void it("gives removal commands that a shell passes the worktree path through unchanged, spaces, quotes and $ included", () => {
		const path = "/tmp/kept tree/it's $HOME;echo injected";
		const reason = keptForContinuedChildrenReason(path, "pi-subagents/writer/c0ffee", []);
		const commands = [...reason.matchAll(/`(git worktree (?:unlock|remove) [^`]*)`/g)].map((match) => match[1]);

		assert.equal(commands.length, 2, reason);

		for (const command of commands) {
			const run = spawnSync("sh", ["-c", `git() { printf '%s\\n' "$@"; }; ${command}`], { encoding: "utf8" });

			assert.deepEqual(run.stdout.split("\n").slice(2, -1), [path], command);
		}
	});

	void it("names every continued subagent that parallel launches recorded", async () => {
		const leftover = await leaveStoppedChild(false);
		const names = Array.from({ length: 12 }, (_, index) => `grand-${index}`);

		await Promise.all(names.map((name) => recordContinuedChild(leftover.folder, { name, cwd: leftover.worktree })));
		const notice = await sweep(leftover);

		const reason = notice?.kept[0]?.reason ?? JSON.stringify(notice);

		for (const name of names) assert.ok(reason.includes(name), `${name} is missing: ${reason}`);
	});

	void it("lets the sweep delete the records once the worktree and its branch were removed by hand", async () => {
		const leftover = await leaveStoppedChild(true);
		gitOut(leftover.repo, ["worktree", "unlock", leftover.worktree]);
		gitOut(leftover.repo, ["worktree", "remove", "--force", leftover.worktree]);
		gitOut(leftover.repo, ["branch", "-D", leftover.branch]);

		await sweep(leftover);

		assert.ok(!existsSync(leftover.folder), "the records folder is gone");
	});

	void it("is never removed, in any order of run-end capture, sweep and writes; an unflagged one is removed by the first of them", async () => {
		const step = fc.constantFrom("capture", "sweep", "write");

		await fc.assert(
			fc.asyncProperty(fc.boolean(), fc.array(step, { minLength: 1, maxLength: 4 }), async (flagged, steps) => {
				const leftover = await leaveStoppedChild(flagged);
				const writes: string[] = [];
				let collected = false;

				for (const [index, kind] of steps.entries()) {
					if (kind === "write") {
						if (existsSync(leftover.worktree)) {
							const line = `write ${index}\n`;
							appendFileSync(join(leftover.worktree, "a.txt"), line);
							writes.push(line);
						}
					} else {
						// oxlint-disable-next-line no-await-in-loop -- each step acts on what the previous one left
						await (kind === "capture" ? captureAtRunEnd(leftover) : sweep(leftover));
						collected = true;
					}

					if (flagged) {
						assert.ok(
							existsSync(leftover.worktree),
							`flagged folder removed after ${steps.slice(0, index + 1).join(", ")}`,
						);
						assertUntouched(leftover, steps.slice(0, index + 1).join(", "));
						const text = readFileSync(join(leftover.worktree, "a.txt"), "utf8");

						for (const line of writes) assert.ok(text.includes(line), `lost ${line.trim()} after ${steps.join(", ")}`);
					} else if (collected) {
						assert.ok(
							!existsSync(leftover.worktree),
							`unflagged folder kept after ${steps.slice(0, index + 1).join(", ")}`,
						);
					}
				}
			}),
			{ numRuns: 15 },
		);
	});
});
