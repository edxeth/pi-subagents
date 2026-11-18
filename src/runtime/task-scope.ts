import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { PI_SUBAGENT_TIMEOUT_WRAP_UP } from "../tools/timeout-reminders.ts";
import { restoreObservationTask, startObservationTask } from "./observation-ledger.ts";

interface TaskScopeSlot {
	electedAt: object | undefined;
	owner: object | undefined;
}

declare global {
	var piSubagentsTaskScopeV1: TaskScopeSlot | undefined;
}

const slot = (globalThis.piSubagentsTaskScopeV1 ??= { electedAt: undefined, owner: undefined });

function taskSessionFile(ctx: ExtensionContext, env: NodeJS.ProcessEnv) {
	return ctx.sessionManager.getSessionFile() ?? (env.PI_SUBAGENT_SESSION || undefined);
}

export function installTaskScope(pi: ExtensionAPI, env: NodeJS.ProcessEnv) {
	const installer = {};
	const wrapUp = env[PI_SUBAGENT_TIMEOUT_WRAP_UP] === "1";

	pi.on("session_start", (event, ctx) => {
		if (slot.electedAt === event) return;
		slot.electedAt = event;
		slot.owner = installer;
		restoreObservationTask(taskSessionFile(ctx, env));
	});
	pi.on("input", (event, ctx) => {
		if (slot.owner === installer && event.source !== "extension" && !wrapUp) {
			startObservationTask(taskSessionFile(ctx, env));
		}

		return { action: "continue" as const };
	});
}
