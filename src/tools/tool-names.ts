/**
 * Single source of truth for tool names that pi-subagents itself registers
 * or treats specially. Importing constants from here instead of repeating
 * string literals keeps the classifier, orchestrator allowlist, deny-tool
 * defaults, and tool-registration sites in lockstep when names change.
 */

// Tools that pi-subagents registers (or owns the protocol for):
export const SUBAGENT_TOOL_NAME = "subagent";

export const SUBAGENT_RESUME_TOOL_NAME = "subagent_resume";

export const SUBAGENT_KILL_TOOL_NAME = "subagent_kill";

export const SET_TAB_TITLE_TOOL_NAME = "set_tab_title";

export const SUBAGENT_MESSAGE_TOOL_NAME = "subagent_message";

/** A background child waits for its parent's answer to its open question (ticket 14); child-side only. */
export const SUBAGENT_WAIT_ANSWER_TOOL_NAME = "subagent_wait_answer";

/** Observation of the caller's running children; registered with the spawning tools. */
export const SUBAGENT_STATUS_TOOL_NAME = "subagent_status";

/**
 * A shell command run in the background, so the session's tool calls stay
 * short and its children's messages reach it (ADR 0007); registered with the
 * spawning tools. Not in `PI_SUBAGENTS_TOOL_NAMES`: the worktree guard checks
 * its command like `bash`'s, and it has no turn contract, so its exposure is
 * Pi's default and a codemode script may call it.
 */
export const BACKGROUND_COMMAND_TOOL_NAME = "background_command";

// Child-side protocol tool provided by the bundled subagent extension:
export const SUBAGENT_DONE_TOOL_NAME = "subagent_done";

/**
 * Exposure of every tool pi-subagents registers, in the parent and in the
 * child. These tools launch, stop, or end agent runs, and their turn and
 * delivery contracts hold only for calls the model makes itself: a launch
 * made inside a codemode script cannot end the parent turn, and a nested
 * `subagent_done` or `subagent_message` result is not the child's last tool result.
 * `model-only` keeps them declared when an orchestrating tool hides the other
 * tools (codemode with `codemode.mode: "only"`, or an adapter's own `exec`
 * tool), and keeps scripts from calling them.
 */
export const SUBAGENT_TOOL_EXPOSURE = "model-only";

/** Every tool pi-subagents registers, in the parent or in the child: exempt from the worktree guard. */
export const PI_SUBAGENTS_TOOL_NAMES: readonly string[] = [
	SUBAGENT_TOOL_NAME,
	SUBAGENT_RESUME_TOOL_NAME,
	SUBAGENT_KILL_TOOL_NAME,
	SET_TAB_TITLE_TOOL_NAME,
	SUBAGENT_MESSAGE_TOOL_NAME,
	SUBAGENT_WAIT_ANSWER_TOOL_NAME,
	SUBAGENT_DONE_TOOL_NAME,
	SUBAGENT_STATUS_TOOL_NAME,
];

/**
 * Tools that LAUNCH a subagent run. Used by the mixed-batch classifier to
 * tell launches apart from siblings.
 */
export const SUBAGENT_LAUNCH_TOOL_NAMES: ReadonlySet<string> = new Set([SUBAGENT_TOOL_NAME, SUBAGENT_RESUME_TOOL_NAME]);

/**
 * Tools the parent uses to manage subagents. Gated by the spawning policy in
 * agent frontmatter and the caller's inherited spawn budget.
 */
export const SPAWNING_TOOL_NAMES: ReadonlySet<string> = new Set([
	SUBAGENT_TOOL_NAME,
	SUBAGENT_RESUME_TOOL_NAME,
	SUBAGENT_KILL_TOOL_NAME,
]);

/**
 * Parent-side tools allowed when PI_ORCHESTRATOR_MODE=1 turns the parent
 * into a delegation-only orchestrator.
 */
export const ORCHESTRATOR_ALLOWED_TOOL_NAMES: ReadonlySet<string> = new Set([
	SUBAGENT_TOOL_NAME,
	SUBAGENT_KILL_TOOL_NAME,
	SUBAGENT_RESUME_TOOL_NAME,
	SET_TAB_TITLE_TOOL_NAME,
	SUBAGENT_MESSAGE_TOOL_NAME,
	SUBAGENT_STATUS_TOOL_NAME,
]);
