import { realpathSync } from "node:fs";
import { join } from "node:path";
import { createChildWorktree } from "../../src/worktree/create.ts";
import { describeCheckout, listProtectedRoots, pathForms } from "../../src/worktree/paths.ts";
import { acquireClaim } from "../../src/worktree/claim.ts";
import { recordsFolder } from "../../src/worktree/record-files.ts";
import { snapshotCheckout } from "../../src/worktree/snapshot.ts";
import { createTestDir } from "./fixture-kit.ts";
import { createCommittedRepository, gitOut } from "./git-repository.ts";
import { liveClaimant } from "./worktree-records.ts";

const CHILD_ID = "0123456789ab";

const AGENT = "writer";

export interface WorktreeChildFixture {
	outer: string;
	main: string;
	parent: string;
	root: string;
	worktree: string;
	records: string;
	branch: string;
	env: Record<string, string>;
}

export async function startWorktreeChild() {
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
