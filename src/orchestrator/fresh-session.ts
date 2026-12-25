import type { ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import type { OrchestratorController } from "./orchestrator-controller.ts";
import { getOrchestratorGuardMessage } from "./orchestrator-guard.ts";
import { appendOrchestratorSessionState } from "./orchestrator-state.ts";

export async function startFreshSession(
	controller: OrchestratorController,
	ctx: ExtensionCommandContext,
	targetMode: boolean,
) {
	try {
		// WARNING: read the session file before the guard re-check; moving the read after it changes what the guards check.
		const parentSession = ctx.sessionManager.getSessionFile();
		const blocked = getOrchestratorGuardMessage(controller.getSnapshot(ctx));

		if (blocked !== undefined) {
			ctx.ui.notify(blocked, "warning");

			return;
		}

		await ctx.newSession({
			parentSession,
			setup: async (sessionManager) => {
				appendOrchestratorSessionState(sessionManager, targetMode);
			},
		});
	} catch (error) {
		const kind = targetMode ? "orchestrator" : "normal";
		const reason = error instanceof Error ? error.message : String(error);

		ctx.ui.notify(`Could not start a fresh ${kind} session: ${reason}`, "error");
	}
}
