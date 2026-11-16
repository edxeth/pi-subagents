import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { isSubagentChildEnvironment } from "./orchestrator-policy.ts";
import { readOwnProcessGroup } from "./process-group-liveness.ts";

/**
 * The leftover worktree sweep at session start (README "Cleanup and the
 * leftover sweep"): once a top-level session has started, save the leftover
 * child worktrees of its repository whose children are proven stopped
 * (`src/worktree/sweep.ts`). A child session never sweeps. The sweep runs
 * after the session start's event loop turn, off the startup path, and
 * returns at once when the repository has no records. Its outcome reaches
 * the user through `notify`, which the extension binds to the session's
 * screen.
 */

export type SweepNoticeLevel = "info" | "warning" | "error";

export type SweepNotify = (message: string, level: SweepNoticeLevel) => void;

/** The sweep module loads only here, so the startup import graph does not grow. */
async function sweepLeftoverWorktreesOf(
	cwd: string,
	sessionId: string,
): Promise<{ message: string; level: SweepNoticeLevel } | undefined> {
	const { formatSweepNotice, sweepLeftoverWorktrees } = await import("../worktree/sweep.ts");

	const notice = await sweepLeftoverWorktrees({
		cwd,
		// Read only when the repository has records to sweep: `ps` is the only way to learn the group.
		claimant: async () => ({ pid: process.pid, pgid: await readOwnProcessGroup(), sessionId }),
	});

	if (
		notice === null ||
		[notice.saved, notice.kept, notice.deletedRecords, notice.removedUnregistered].every((items) => items.length === 0)
	) {
		return undefined;
	}

	return { message: formatSweepNotice(notice), level: notice.kept.length > 0 ? "warning" : "info" };
}

async function runLeftoverWorktreeSweep(cwd: string, sessionId: string, notify: SweepNotify): Promise<void> {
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

export function scheduleLeftoverWorktreeSweep(ctx: ExtensionContext, notify: SweepNotify): void {
	if (isSubagentChildEnvironment()) return;

	const { cwd } = ctx;
	const sessionId = ctx.sessionManager.getSessionId();

	setTimeout(() => {
		void runLeftoverWorktreeSweep(cwd, sessionId, notify);
	}, 0);
}
