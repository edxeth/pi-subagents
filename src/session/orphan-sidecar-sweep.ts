import { join } from "node:path";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { getAgentConfigDir } from "../agents/config-dir.ts";
import { isSubagentChildEnvironment } from "../launch/child-environment.ts";
import type { SweepNotify } from "../worktree/lifecycle/worktree-leftover-sweep.ts";

async function runOrphanSidecarSweep(sessionFile: string | undefined, notify: SweepNotify) {
	try {
		const { sweepOrphanSidecars } = await import("./session-sidecars.ts");

		await sweepOrphanSidecars(sessionFile, join(getAgentConfigDir(), "sessions"));
	} catch (error) {
		notify(
			`The cleanup of side files of deleted sessions failed: ${error instanceof Error ? error.message : String(error)}`,
			"error",
		);
	}
}

// WARNING: a one-shot run (print, json) would wait for the scan before it exits, so only long-lived top-level sessions sweep.
export function sweepsOrphanSidecars(mode: ExtensionContext["mode"], env: NodeJS.ProcessEnv = process.env) {
	return !isSubagentChildEnvironment(env) && mode !== "print" && mode !== "json";
}

export function scheduleOrphanSidecarSweep(ctx: ExtensionContext, notify: SweepNotify) {
	if (!sweepsOrphanSidecars(ctx.mode)) return undefined;
	const sessionFile = ctx.sessionManager.getSessionFile() ?? undefined;

	return new Promise<void>((resolve) => {
		setTimeout(() => {
			void runOrphanSidecarSweep(sessionFile, notify).then(resolve);
		}, 0);
	});
}
