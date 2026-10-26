import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { PI_SUBAGENT_TIMEOUT_WRAP_UP } from "../tools/timeout-reminders.ts";
import { restoreObservationTask, startObservationTask } from "./observation-ledger.ts";

/**
 * The one owner of a session's task scope (ADR 0006, "Budgets"). Every
 * per-task budget (observation output, the message budgets) lives in one task
 * record per session (`observation-ledger.ts`). This module decides which
 * session file stores that record and when a task starts.
 *
 * A spawning child loads two consumers in one process: the main extension
 * (`subagent_status`) and the child extension (the message receiver). Each
 * installs this scope, but only one installer acts per session start: the
 * first whose `session_start` handler sees that event. Pi passes one event
 * object to every handler of one emit, so the other installers of the same
 * start stay passive, and a later start (a reload, a session switch) elects
 * again. That way one input starts exactly one task, and a letter charged
 * while another extension's input handler runs is never reset away.
 *
 * Typebox-free: it runs in the child extension graph.
 */

interface TaskScopeSlot {
	/** The `session_start` event the current owner was elected at. */
	electedAt: object | undefined;
	owner: object | undefined;
}

declare global {
	/** Kept across `/reload`, like the ledger it schedules. */
	var piSubagentsTaskScopeV1: TaskScopeSlot | undefined;
}

const slot = (globalThis.piSubagentsTaskScopeV1 ??= { electedAt: undefined, owner: undefined });

/**
 * Where the task record is stored: the session's own file; for a `no-session`
 * child, the session path its launch named (`PI_SUBAGENT_SESSION`, where its
 * inbox lives too); otherwise nowhere, and the task stays in memory (a
 * top-level session without a session file).
 */
function taskSessionFile(ctx: ExtensionContext, env: NodeJS.ProcessEnv): string | undefined {
	return ctx.sessionManager.getSessionFile() ?? (env.PI_SUBAGENT_SESSION || undefined);
}

/**
 * Continue the recorded task at every session start (startup, reload, a
 * resume, a switch), and start a new task on new task input: the launch or
 * resume task, or the human's prompt. Prompts the runtime sends
 * (`source: "extension"`) and the prompt of a timeout wrap-up run start none.
 */
export function installTaskScope(pi: ExtensionAPI, env: NodeJS.ProcessEnv): void {
	const installer = {};
	const wrapUp = env[PI_SUBAGENT_TIMEOUT_WRAP_UP] === "1";

	// Restoring can throw for an unreadable budget file; other handlers of the event still run.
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
