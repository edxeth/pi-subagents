import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { rendersFromPromptOptions } from "./child-system-prompt.ts";
import { PI_SUBAGENTS_TOOL_NAMES } from "./tool-names.ts";
import type { WorktreeChild } from "./worktree-child.ts";

/**
 * Installs the worktree child's prompt note, `tool_call` guard, and
 * `child.json` write (plan decisions 6 and 13) in the mandatory child
 * extension. Every child loads this module, so it stays lean: it reads one env
 * value, and only a worktree child imports `worktree-child.ts` (with its Git,
 * `ps`, and record imports), on its first event.
 */

/** The child's own worktree; blank or unset for a child without one (src/launch/worktree-launch.ts). */
const WORKTREE_PATH_ENV = "PI_SUBAGENT_WORKTREE_PATH";

/** System prompt section that carries the worktree note. */
export const WORKTREE_NOTE_SECTION = "subagent_worktree";

const EXEMPT_TOOLS: ReadonlySet<string> = new Set(PI_SUBAGENTS_TOOL_NAMES);

type WorktreeChildModule = Pick<typeof import("./worktree-child.ts"), "createWorktreeChild">;

/** The dynamic import boundary: the only way this module reaches `worktree-child.ts`. */
type WorktreeChildLoader = () => Promise<WorktreeChildModule>;

const loadWorktreeChildModule: WorktreeChildLoader = () => import("./worktree-child.ts");

function errorText(cause: unknown): string {
	return cause instanceof Error ? cause.message : String(cause);
}

/**
 * Install the worktree hooks when `env` names a worktree; returns whether it
 * did. A child without a worktree gets no handler and never loads the module.
 */
export function installWorktreeChild(
	pi: ExtensionAPI,
	env: NodeJS.ProcessEnv = process.env,
	load: WorktreeChildLoader = loadWorktreeChildModule,
): boolean {
	if (!env[WORKTREE_PATH_ENV]?.trim()) return false;

	let loaded: Promise<WorktreeChild> | undefined;
	const worktreeChild = () => (loaded ??= load().then((module) => module.createWorktreeChild(env)));

	// Every session_start, also the one after a reload: child.json holds the latest identity, never a lifecycle state.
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

		// A section, as the time budget uses, leaves the prompt open to the sections later extensions add.
		if (rendersFromPromptOptions(event)) {
			event.systemPromptOptions.sections[WORKTREE_NOTE_SECTION] = note;

			return undefined;
		}

		return { systemPrompt: `${event.systemPrompt}\n\n${note}` };
	});

	// A codemode script is covered through its calls: each tool call it makes reaches this handler on its own.
	pi.on("tool_call", async (event) => {
		// pi-subagents' own tools stay usable even when the guard cannot run, so the child can still finish.
		if (EXEMPT_TOOLS.has(event.toolName)) return undefined;

		try {
			return await (await worktreeChild()).checkToolCall(event.toolName, event.input);
		} catch (error) {
			return { block: true, reason: `Blocked: the worktree guard could not check this call (${errorText(error)}).` };
		}
	});

	return true;
}
