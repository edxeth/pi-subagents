import { getWorktreeSidecarPath, readWorktreeSidecar, writeWorktreeSidecar } from "../session/worktree-sidecar.ts";
import type { SubagentResult, WorktreeRunEndReport } from "../types.ts";

/**
 * Record in the worktree sidecar that a handoff with changes reached the
 * parent (plan decision 6). Returns a notice for the parent when that fails.
 */
function recordChangesDelivered(report: WorktreeRunEndReport): string {
	const delivery = report.changesDelivery;

	if (!delivery) return "";

	try {
		const current = readWorktreeSidecar(delivery.sessionFile);

		if (current?.handoffWithChangesDelivered === true) return "";

		writeWorktreeSidecar(delivery.sessionFile, {
			// The run end's own sidecar write failed when there is none; its capture commit is the one to keep.
			lastCaptureCommit: current === null ? delivery.lastCaptureCommit : current.lastCaptureCommit,
			handoffWithChangesDelivered: true,
		});

		return "";
	} catch (error) {
		return `\n\nRecording the delivery of this handoff in ${getWorktreeSidecarPath(delivery.sessionFile)} failed: ${error instanceof Error ? error.message : String(error)}. Keep the branch until its changes are integrated: a later run of this child without changes could otherwise delete it.`;
	}
}

/**
 * The run-end note of a worktree child, with its separator, for a text that
 * goes to the parent now: a steer, or the result of a wait or a join. Empty
 * for a child without a worktree. Call it only where the text is delivered:
 * a note that hands back changes is recorded as delivered first, which errs
 * toward keeping the branch when the send then fails, never toward deleting
 * it.
 */
export function deliverWorktreeNote(result: Pick<SubagentResult, "worktreeRunEnd">): string {
	const report = result.worktreeRunEnd;

	if (!report) return "";

	return `\n\n${report.note}${recordChangesDelivered(report)}`;
}

/**
 * A presentation text (the expanded summary or the ping message that the TUI
 * renderers show) with a delivered worktree note after it: the internal
 * summary stays the child's own text, but the operator sees the handoff too.
 */
export function withWorktreeNote(text: string, deliveredNote: string): string {
	if (deliveredNote === "") return text;

	return text.trim() === "" ? deliveredNote.trimStart() : `${text}${deliveredNote}`;
}
