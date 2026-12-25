import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { isSubagentChildEnvironment } from "../../launch-contract/child-launch-env.ts";
import { ownClaimant } from "./worktree-creation.ts";

type SweepNoticeLevel = "info" | "warning" | "error";

export type SweepNotify = (message: string, level: SweepNoticeLevel) => void;

async function runLeftoverWorktreeSweep(cwd: string, sessionId: string, notify: SweepNotify) {
	try {
		const { formatSweepNotice, sweepLeftoverWorktrees } = await import("./sweep.ts");
		const notice = await sweepLeftoverWorktrees({ cwd, claimant: () => ownClaimant(sessionId) });

		if (notice === null) return;

		for (const { message, level } of formatSweepNotice(notice)) notify(message, level);
	} catch (error) {
		const reason = error instanceof Error ? error.message : String(error);

		notify(`The leftover worktree sweep in ${cwd} failed: ${reason}`, "error");
	}
}

export function scheduleLeftoverWorktreeSweep(ctx: ExtensionContext, notify: SweepNotify) {
	if (isSubagentChildEnvironment()) return;

	const { cwd } = ctx;
	const sessionId = ctx.sessionManager.getSessionId();

	// WARNING: neither the sweep nor its modules may slow down session_start, which Pi awaits before the first prompt.
	setTimeout(() => {
		void runLeftoverWorktreeSweep(cwd, sessionId, notify);
	}, 0);
}
