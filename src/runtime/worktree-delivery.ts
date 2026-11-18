import { getWorktreeSidecarPath, readWorktreeSidecar, writeWorktreeSidecar } from "../session/worktree-sidecar.ts";
import type { SubagentResult, WorktreeRunEndReport } from "../types.ts";

function recordChangesDelivered(report: WorktreeRunEndReport) {
	const delivery = report.changesDelivery;

	if (!delivery) return "";

	try {
		const current = readWorktreeSidecar(delivery.sessionFile);

		if (current?.handoffWithChangesDelivered === true) return "";

		writeWorktreeSidecar(delivery.sessionFile, {
			lastCaptureCommit: current === null ? delivery.lastCaptureCommit : current.lastCaptureCommit,
			handoffWithChangesDelivered: true,
		});

		return "";
	} catch (error) {
		return `\n\nRecording the delivery of this handoff in ${getWorktreeSidecarPath(delivery.sessionFile)} failed: ${error instanceof Error ? error.message : String(error)}. Keep the branch until its changes are integrated: a later run of this child without changes could otherwise delete it.`;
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
