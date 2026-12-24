import type { RunningSubagent } from "../../types.ts";

export function worktreeFallbackWarning(running: Pick<RunningSubagent, "name" | "worktreeFallback">) {
	const fallback = running.worktreeFallback;

	if (!fallback) return undefined;

	return `Warning: sub-agent "${running.name}" works directly in ${fallback.folder}, not in a child worktree: ${fallback.reason}. Its edits land there, and its result has no handoff to integrate.`;
}
