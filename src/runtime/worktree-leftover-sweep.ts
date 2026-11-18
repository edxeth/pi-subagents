import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { isSubagentChildEnvironment } from "./orchestrator-policy.ts";
import { readOwnProcessGroup } from "./process-group-liveness.ts";

export type SweepNoticeLevel = "info" | "warning" | "error";

export type SweepNotify = (message: string, level: SweepNoticeLevel) => void;

async function sweepLeftoverWorktreesOf(cwd: string, sessionId: string) {
	const { formatSweepNotice, sweepLeftoverWorktrees } = await import("../worktree/sweep.ts");

	const notice = await sweepLeftoverWorktrees({
		cwd,
		claimant: async () => ({ pid: process.pid, pgid: await readOwnProcessGroup(), sessionId }),
	});

	if (
		notice === null ||
		[notice.saved, notice.kept, notice.deletedRecords, notice.removedUnregistered].every((items) => items.length === 0)
	) {
		return undefined;
	}

	return {
		message: formatSweepNotice(notice),
		level: notice.kept.length > 0 ? "warning" : "info",
	} satisfies { message: string; level: SweepNoticeLevel };
}

async function runLeftoverWorktreeSweep(cwd: string, sessionId: string, notify: SweepNotify) {
	let notice: Awaited<ReturnType<typeof sweepLeftoverWorktreesOf>>;

	try {
		notice = await sweepLeftoverWorktreesOf(cwd, sessionId);
	} catch (error) {
		const reason = error instanceof Error ? error.message : String(error);

		notify(`The leftover worktree sweep in ${cwd} failed: ${reason}`, "error");

		return;
	}

	if (notice) notify(notice.message, notice.level);
}

export function scheduleLeftoverWorktreeSweep(ctx: ExtensionContext, notify: SweepNotify) {
	if (isSubagentChildEnvironment()) return;

	const { cwd } = ctx;
	const sessionId = ctx.sessionManager.getSessionId();

	setTimeout(() => {
		void runLeftoverWorktreeSweep(cwd, sessionId, notify);
	}, 0);
}
