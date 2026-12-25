import { registerHooks } from "node:module";
import { describe, it } from "node:test";
import { isolateGitForSuite } from "../../../../test/support/git-repository.ts";
import { assert } from "../../../../test/support/index.ts";
import { extensionContext } from "../../../../test/support/extension-context.ts";
import { ExtensionRecorder } from "../../../../test/support/extension-recorder.ts";
import { startWorktreeChild } from "../../../../test/support/worktree-child.ts";
import { beforeAgentStartEvent, sessionStartEvent } from "../../../../test/support/extension-events.ts";

const loaded: string[] = [];

registerHooks({
	load(url, context, nextLoad) {
		loaded.push(url);

		return nextLoad(url, context);
	},
});

const { installWorktreeChild } = await import("../worktree-child-hooks.ts");

function worktreeModuleLoads() {
	return loaded.filter((url) => new URL(url).pathname.endsWith("/worktree-child.ts") && !url.includes("/test/")).length;
}

void describe("when a child loads the worktree module", () => {
	isolateGitForSuite();

	void it("installs nothing and never loads the worktree module when the worktree path is blank", () => {
		Object.assign(process.env, { PI_SUBAGENT_WORKTREE_PATH: "", PI_SUBAGENT_WORKTREE_ROOT: "/worktrees" });
		const recorder = new ExtensionRecorder();

		installWorktreeChild(recorder.api);

		assert.equal(worktreeModuleLoads(), 0, "the dynamic import boundary is never crossed");
		assert.equal(recorder.handlers.size, 0, "no handler is installed");
	});

	void it("loads the worktree module only on the first event of a worktree child", async () => {
		const child = await startWorktreeChild();
		Object.assign(process.env, child.env);
		const recorder = new ExtensionRecorder();

		installWorktreeChild(recorder.api);
		assert.equal(worktreeModuleLoads(), 0, "installing does not load the module");

		await recorder.emitAndCollect(sessionStartEvent(), extensionContext());
		await recorder.emitAndCollect(beforeAgentStartEvent("Base prompt."), extensionContext());
		assert.equal(worktreeModuleLoads(), 1, "the module loads once");
	});
});
