import type { WorktreeRunEndReport } from "./worktree-handback.ts";
import type { SubagentResult } from "../../types.ts";
import { getWorktreeSidecarPath, recordDelivery } from "./worktree-sidecar.ts";

function recordChangesDelivered({ changesDelivery }: WorktreeRunEndReport) {
	if (!changesDelivery) return "";

	try {
		recordDelivery(changesDelivery);

		return "";
	} catch (error) {
		return `\n\nRecording the delivery of this handoff in ${getWorktreeSidecarPath(changesDelivery.sessionFile)} failed: ${error instanceof Error ? error.message : String(error)}. Keep the branch until its changes are integrated: a later run of this child without changes could otherwise delete it.`;
	}
}

export function deliverWorktreeNote(result: Pick<SubagentResult, "worktreeRunEnd">) {
	const report = result.worktreeRunEnd;

	if (!report) return "";

	return `\n\n${report.note}${recordChangesDelivered(report)}`;
}

export function withWorktreeNote(text: string, deliveredNote: string) {
	if (deliveredNote === "") return text;

	return text.trim() === "" ? deliveredNote.trimStart() : `${text}${deliveredNote}`;
}
