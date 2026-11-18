import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { rendersFromPromptOptions } from "./child-system-prompt.ts";
import { PI_SUBAGENTS_TOOL_NAMES } from "./tool-names.ts";
import type { WorktreeChild } from "./worktree-child.ts";

const WORKTREE_PATH_ENV = "PI_SUBAGENT_WORKTREE_PATH";

export const WORKTREE_NOTE_SECTION = "subagent_worktree";

const EXEMPT_TOOLS: ReadonlySet<string> = new Set(PI_SUBAGENTS_TOOL_NAMES);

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
	if (!env[WORKTREE_PATH_ENV]?.trim()) return false;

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

	pi.on("tool_call", async (event) => {
		if (EXEMPT_TOOLS.has(event.toolName)) return undefined;

		try {
			return await (await worktreeChild()).checkToolCall(event.toolName, event.input);
		} catch (error) {
			return { block: true, reason: `Blocked: the worktree guard could not check this call (${errorText(error)}).` };
		}
	});

	return true;
}
