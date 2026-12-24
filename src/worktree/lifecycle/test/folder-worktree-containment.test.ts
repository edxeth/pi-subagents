import { existsSync, mkdirSync, realpathSync, symlinkSync } from "node:fs";
import { afterEach, describe, it } from "node:test";
import { folderWorktreeEnv, keepFolderWorktreeForContinuedChild } from "../worktree-launch.ts";
import { assert, createTestDir, join } from "../../../../test/support/index.ts";

const FOLDER_KEYS = ["PI_SUBAGENT_FOLDER_WORKTREE", "PI_SUBAGENT_FOLDER_WORKTREE_RECORDS"] as const;

function inheritFolderWorktree() {
	const root = realpathSync(createTestDir());
	const worktree = join(root, "worktree");
	const outside = join(root, "outside");
	const records = join(root, "records");
	mkdirSync(join(worktree, "sub"), { recursive: true });
	mkdirSync(outside);
	mkdirSync(records);
	process.env.PI_SUBAGENT_FOLDER_WORKTREE = worktree;
	process.env.PI_SUBAGENT_FOLDER_WORKTREE_RECORDS = records;

	return { root, worktree, outside, records };
}

async function launchContinued(cwd: string) {
	await keepFolderWorktreeForContinuedChild({ name: "keeper", cwd, parentClosePolicy: "continue" });

	return folderWorktreeEnv(undefined, cwd).PI_SUBAGENT_FOLDER_WORKTREE;
}

void describe("which child folders lie inside the folder worktree", () => {
	afterEach(() => {
		for (const key of FOLDER_KEYS) delete process.env[key];
	});

	void it("counts a folder reached through a link inside the worktree that points outside as outside", async () => {
		const { worktree, outside, records } = inheritFolderWorktree();
		symlinkSync(outside, join(worktree, "link"));

		assert.equal(await launchContinued(join(worktree, "link")), "");
		assert.equal(existsSync(join(records, "keep")), false, "no keep entry for a child working outside");
	});

	void it("counts a folder reached through a link outside the worktree that points inside as inside", async () => {
		const { root, worktree, records } = inheritFolderWorktree();
		symlinkSync(join(worktree, "sub"), join(root, "into"));

		assert.equal(await launchContinued(join(root, "into")), worktree);
		assert.equal(existsSync(join(records, "keep")), true);
	});

	void it("counts a folder inside a worktree named through a link as inside", async () => {
		const { root, worktree, records } = inheritFolderWorktree();
		symlinkSync(worktree, join(root, "worktree-link"));
		process.env.PI_SUBAGENT_FOLDER_WORKTREE = join(root, "worktree-link");

		assert.equal(await launchContinued(join(worktree, "sub")), join(root, "worktree-link"));
		assert.equal(existsSync(join(records, "keep")), true);
	});

	void it("places a folder that does not exist yet where its deepest existing folder physically lies", () => {
		const { worktree, outside } = inheritFolderWorktree();
		symlinkSync(outside, join(worktree, "link"));

		assert.equal(folderWorktreeEnv(undefined, join(worktree, "not-yet")).PI_SUBAGENT_FOLDER_WORKTREE, worktree);
		assert.equal(folderWorktreeEnv(undefined, join(outside, "not-yet")).PI_SUBAGENT_FOLDER_WORKTREE, "");
		assert.equal(folderWorktreeEnv(undefined, join(worktree, "link", "not-yet")).PI_SUBAGENT_FOLDER_WORKTREE, "");
	});
});
