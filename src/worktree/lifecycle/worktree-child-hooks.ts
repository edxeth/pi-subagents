import { isWorktreeChild } from "../../launch/child-launch-env.ts";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { rendersFromPromptOptions } from "../../child/child-system-prompt.ts";
import type { WorktreeChild } from "./worktree-child.ts";

export const WORKTREE_NOTE_SECTION = "subagent_worktree";

type WorktreeChildModule = Pick<typeof import("./worktree-child.ts"), "createWorktreeChild">;

type WorktreeChildLoader = () => Promise<WorktreeChildModule>;

const loadWorktreeChildModule: WorktreeChildLoader = () => import("./worktree-child.ts");

function errorText(cause: unknown) {
	return cause instanceof Error ? cause.message : String(cause);
}

export function installWorktreeChild(
	pi: ExtensionAPI,
	env: NodeJS.ProcessEnv = process.env,
	load: WorktreeChildLoader = loadWorktreeChildModule,
) {
	if (!isWorktreeChild(env)) return false;

	let loaded: Promise<WorktreeChild> | undefined;
	const worktreeChild = () => (loaded ??= load().then((module) => module.createWorktreeChild(env)));

	pi.on("session_start", async (_event, ctx) => {
		let notice: string | undefined;

		try {
			notice = await (await worktreeChild()).recordIdentity();
		} catch (error) {
			notice = `Could not record this child's process identity: ${errorText(error)}`;
		}

		if (notice) ctx.ui.notify(notice, "warning");
	});

	pi.on("before_agent_start", async (event) => {
		const note = await (await worktreeChild()).promptNote();

		if (rendersFromPromptOptions(event)) {
			event.systemPromptOptions.sections[WORKTREE_NOTE_SECTION] = note;

			return undefined;
		}

		return { systemPrompt: `${event.systemPrompt}\n\n${note}` };
	});

	return true;
}
