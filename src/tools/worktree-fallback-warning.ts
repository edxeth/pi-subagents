import type { RunningSubagent } from "../types.ts";

/**
 * The tool-result warning for a child whose launch tried a child worktree and
 * runs in its source folder instead (README "When a launch gets a worktree"),
 * or undefined for any other child.
 */
export function worktreeFallbackWarning(
	running: Pick<RunningSubagent, "name" | "worktreeFallback">,
): string | undefined {
	const fallback = running.worktreeFallback;

	if (!fallback) return undefined;

	return `Warning: sub-agent "${running.name}" works directly in ${fallback.folder}, not in a child worktree: ${fallback.reason}. Its edits land there, and its result has no handoff to integrate.`;
}
