import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { isSubagentChildEnvironment } from "../../launch/child-environment.ts";
import { readOwnProcessGroup } from "../../process/process-group-liveness.ts";

export type SweepNoticeLevel = "info" | "warning" | "error";

export type SweepNotify = (message: string, level: SweepNoticeLevel) => void;

async function sweepLeftoverWorktreesOf(cwd: string, sessionId: string) {
	const { formatSweepNotice, sweepLeftoverWorktrees } = await import("../sweep.ts");

	const notice = await sweepLeftoverWorktrees({
		cwd,
		claimant: async () => ({ pid: process.pid, pgid: await readOwnProcessGroup(), sessionId }),
	});

	return notice === null ? [] : formatSweepNotice(notice);
}

async function runLeftoverWorktreeSweep(cwd: string, sessionId: string, notify: SweepNotify) {
	let notices: Awaited<ReturnType<typeof sweepLeftoverWorktreesOf>>;

	try {
		notices = await sweepLeftoverWorktreesOf(cwd, sessionId);
	} catch (error) {
		const reason = error instanceof Error ? error.message : String(error);

		notify(`The leftover worktree sweep in ${cwd} failed: ${reason}`, "error");

		return;
	}

	for (const notice of notices) notify(notice.message, notice.level);
}

export function scheduleLeftoverWorktreeSweep(ctx: ExtensionContext, notify: SweepNotify) {
	if (isSubagentChildEnvironment()) return;

	const { cwd } = ctx;
	const sessionId = ctx.sessionManager.getSessionId();

	setTimeout(() => {
		void runLeftoverWorktreeSweep(cwd, sessionId, notify);
	}, 0);
}
