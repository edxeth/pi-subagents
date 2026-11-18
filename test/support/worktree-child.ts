import { realpathSync } from "node:fs";
import { join } from "node:path";
import { createChildWorktree } from "../../src/worktree/create.ts";
import { describeCheckout, listProtectedRoots, pathForms } from "../../src/worktree/paths.ts";
import { acquireClaim, recordsFolder } from "../../src/worktree/record.ts";
import { snapshotCheckout } from "../../src/worktree/snapshot.ts";
import { createTestDir } from "./fixture-kit.ts";
import { createCommittedRepository, gitOut } from "./git-repository.ts";
import { liveClaimant } from "./worktree-records.ts";

/** A worktree child's checkouts and env, for the child-side suites (`test/tools/worktree-child*.test.ts`). Call inside a suite that runs `isolateGitForSuite`. */

const CHILD_ID = "0123456789ab";

const AGENT = "writer";

export interface WorktreeChildFixture {
	/** A fresh real-path folder that holds everything below. */
	outer: string;
	/** The main checkout of the repository. */
	main: string;
	/** The parent checkout: a linked worktree of `main`, the checkout the child hands back to. */
	parent: string;
	/** The folder of all child worktrees. */
	root: string;
	/** The child's own worktree (real path). */
	worktree: string;
	records: string;
	branch: string;
	/** The internal env the launch gives this child. */
	env: Record<string, string>;
}

/**
 * A child worktree made the way the launch makes one: a snapshot of a linked
 * parent checkout that holds an untracked nested repository with a commit
 * (it arrives as an empty gitlink folder), `createChildWorktree`, and a
 * claim held by the parent.
 */
export async function startWorktreeChild(): Promise<WorktreeChildFixture> {
	const outer = realpathSync(createTestDir());
	const main = createCommittedRepository(join(outer, "main"), { "src/app.ts": "base\n" });
	const parent = join(outer, "parent");
	gitOut(main, ["worktree", "add", "--quiet", "-b", "feature", parent]);
	createCommittedRepository(join(parent, "vendor", "lib"), { "lib.txt": "nested\n" });

	const checkout = await describeCheckout(parent);
	const snapshot = await snapshotCheckout(checkout, { message: "pi-subagents launch snapshot" });
	const root = join(outer, "agent", "worktrees");
	await acquireClaim(recordsFolder(checkout.commonDir, CHILD_ID), liveClaimant());

	const created = await createChildWorktree({
		checkout,
		snapshotCommit: snapshot.commit,
		root,
		childId: CHILD_ID,
		agent: AGENT,
		record: {
			childSessionId: `${CHILD_ID}cdef0123`,
			childId: CHILD_ID,
			agent: AGENT,
			parentRoot: checkout.topLevel,
			relativeCwd: "",
			owner: { kind: "session", sessionFile: join(outer, "sessions", "parent.jsonl") },
		},
		protectedRoots: [...(await listProtectedRoots(parent)), ...(await pathForms(root))],
	});

	return {
		outer,
		main,
		parent,
		root,
		worktree: created.worktreePath,
		records: created.recordsFolder,
		branch: created.branch,
		env: {
			PI_SUBAGENT_WORKTREE_ROOT: root,
			PI_SUBAGENT_WORKTREE_PATH: created.worktreePath,
			PI_SUBAGENT_WORKTREE_PARENT_ROOT: checkout.topLevel,
			PI_SUBAGENT_WORKTREE_RECORDS: created.recordsFolder,
			PI_SUBAGENT_WORKTREE_BRANCH: created.branch,
			PI_SUBAGENT_REPOSITORY_ROOT: checkout.topLevel,
		},
	};
}
