import { childSessionFile, isWrapUpRun } from "../launch-contract/child-launch-env.ts";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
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
	return ctx.sessionManager.getSessionFile() ?? childSessionFile(env);
}

export function installTaskScope(pi: ExtensionAPI, env: NodeJS.ProcessEnv) {
	const installer = {};
	const wrapUp = isWrapUpRun(env);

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
