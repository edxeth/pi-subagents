import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { describe, it } from "node:test";
import { prepareWorktreeResume } from "../../src/runtime/worktree-resume.ts";
import { writeChildIdentity } from "../../src/worktree/record.ts";
import { gitLine, isolateGitForSuite } from "../support/git-repository.ts";
import { assert, join } from "../support/index.ts";
import { reapedIdentity } from "../support/process-fixtures.ts";
import {
	coordinate,
	projectAgents,
	registeredWorktrees,
	startFixture,
	writeAgent,
} from "../support/worktree-launch.ts";

/**
 * Plan decision 6 (.scratch/support-worktrees/plan.md): a resume refuses a
 * records folder that holds a `takeover/` folder and names it, because a
 * takeover interrupted after it moved the claim aside leaves exactly that:
 * `takeover/` and no `claim/`. Nothing is created, moved, or deleted; a
 * person removes the folder by hand. Real Git; the child never ran a process.
 */

/** Every entry below `folder`, keyed by relative path: a folder as "<folder>", a file as its text. */
function folderContents(folder: string): Map<string, string> {
	const contents = new Map<string, string>();

	for (const entry of readdirSync(folder, { recursive: true, withFileTypes: true })) {
		const path = join(entry.parentPath, entry.name);
		contents.set(path.slice(folder.length + 1), entry.isDirectory() ? "<folder>" : readFileSync(path, "utf8"));
	}

	return contents;
}

void describe("resuming a worktree child after an interrupted takeover", () => {
	isolateGitForSuite();

	void it("refuses, naming the takeover/ folder, when no claim exists, and leaves the folder, branch, and records alone", async () => {
		const fixture = startFixture();
		writeAgent(projectAgents(fixture), "writer", "mode: background\nauto-exit: true\nworktree: true");
		const launch = await coordinate("writer", fixture.repo, fixture.parentSession);
		const worktree = launch.worktree;
		assert.ok(worktree, "the launch made a child worktree");
		const { metadata } = worktree;
		const sessionFile = launch.prepared.subagentSessionFile;

		// A stopped child whose parent released the claim; then a takeover stopped after it moved a claim aside.
		const stopped = await reapedIdentity();
		await writeChildIdentity(metadata.recordsFolder, stopped);
		await worktree.claim.release();
		const takeover = join(metadata.recordsFolder, "takeover");
		mkdirSync(takeover);
		writeFileSync(join(takeover, "taker.json"), `${JSON.stringify(stopped)}\n`);
		const records = folderContents(metadata.recordsFolder);
		const branchTip = gitLine(fixture.repo, ["rev-parse", metadata.branch]);
		const registered = registeredWorktrees(fixture.repo);

		await assert.rejects(
			prepareWorktreeResume({
				sessionFile,
				metadata,
				agent: "writer",
				parent: { sessionId: "resuming-parent-session", sessionFile: fixture.parentSession },
			}),
			(error: Error) => {
				assert.ok(error.message.includes(sessionFile), `the error names the session: ${error.message}`);
				assert.ok(error.message.includes(takeover), `the error names the takeover/ folder: ${error.message}`);
				assert.match(error.message, /only when no Pi session uses/, "the error says when to delete it");

				return true;
			},
		);

		assert.deepEqual(folderContents(metadata.recordsFolder), records, "no claim was created and nothing was moved");
		assert.ok(existsSync(takeover), "takeover/ stays");
		assert.ok(existsSync(metadata.worktreePath), "the folder stays");
		assert.equal(gitLine(fixture.repo, ["rev-parse", metadata.branch]), branchTip, "the branch stays");
		assert.deepEqual(registeredWorktrees(fixture.repo), registered, "the registration stays");
	});
});
