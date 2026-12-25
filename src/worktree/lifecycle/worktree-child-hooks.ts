import { isWorktreeChild } from "../../launch-contract/child-launch-env.ts";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { addPromptSection } from "../../session/prompt-sections.ts";
import type { WorktreeChild } from "./worktree-child.ts";

export const WORKTREE_NOTE_SECTION = "subagent_worktree";

function errorText(cause: unknown) {
	return cause instanceof Error ? cause.message : String(cause);
}

export function installWorktreeChild(pi: ExtensionAPI) {
	if (!isWorktreeChild()) return;

	let loaded: Promise<WorktreeChild> | undefined;

	const worktreeChild = () =>
		(loaded ??= import("./worktree-child.ts").then((module) => module.createWorktreeChild(process.env)));

	pi.on("session_start", async (_event, ctx) => {
		let notice: string | undefined;

		try {
			notice = await (await worktreeChild()).recordIdentity();
		} catch (error) {
			notice = `Could not record this child's process identity: ${errorText(error)}`;
		}

		if (notice) ctx.ui.notify(notice, "warning");
	});

	pi.on("before_agent_start", async (event) =>
		addPromptSection(event, WORKTREE_NOTE_SECTION, await (await worktreeChild()).promptNote()),
	);
}
