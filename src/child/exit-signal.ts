import { childSessionFile } from "../launch/child-launch-env.ts";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { writeSubagentExitSidecar } from "../session/exit-sidecar.ts";
import type { JsonObject } from "../session/session-json.ts";
import {
	SUBAGENT_COMPLETION_ENTRY,
	SUBAGENT_CONTEXT_PRESSURE_FAILURE_REASON,
	SUBAGENT_CONTEXT_PRESSURE_REASON,
} from "./context-reminders.ts";
import type { FinalContextSnapshot } from "./final-context-snapshot.ts";

export interface ExitSignalWriterDeps {
	pi: Pick<ExtensionAPI, "appendEntry">;
	getFinalContextUsage(): FinalContextSnapshot | undefined;
	hasDeliveredFinalWarning(): boolean;
	flushRunUsage(): void;
}

interface ExitClassification {
	isNormalCompletion: boolean;
	contextPressure: boolean;
	failedWhileSpent: boolean;
}

function classifyExitPayload(
	deps: ExitSignalWriterDeps,
	payload: JsonObject,
	opts?: { supersede?: boolean; autonomous?: boolean },
) {
	const type = payload.type;
	const isNormalCompletion = type === "done";
	const finalWarningHeld = deps.hasDeliveredFinalWarning();

	return {
		isNormalCompletion,
		contextPressure: isNormalCompletion && opts?.autonomous !== false && finalWarningHeld,
		failedWhileSpent: type === "error" && finalWarningHeld,
	} satisfies ExitClassification;
}

function appendCompletionEntry(deps: ExitSignalWriterDeps, contextPressure: boolean) {
	try {
		deps.pi.appendEntry(SUBAGENT_COMPLETION_ENTRY, {
			reason: contextPressure ? SUBAGENT_CONTEXT_PRESSURE_REASON : "normal",
		});
	} catch {}
}

export function createExitSignalWriter(deps: ExitSignalWriterDeps) {
	return function writeExitSignal(payload: JsonObject, opts?: { supersede?: boolean; autonomous?: boolean }) {
		const sessionFile = childSessionFile();

		if (!sessionFile) return "no-session" as const;
		const { isNormalCompletion, contextPressure, failedWhileSpent } = classifyExitPayload(deps, payload, opts);

		// WARNING: the usage report first, and its failure never stops the outcome: a parent that sees the outcome collects at once (ADR 0010).
		try {
			deps.flushRunUsage();
		} catch {}

		const sidecar: JsonObject = { ...payload, ...deps.getFinalContextUsage() };

		if (contextPressure) sidecar.completionReason = SUBAGENT_CONTEXT_PRESSURE_REASON;

		if (failedWhileSpent) sidecar.completionReason = SUBAGENT_CONTEXT_PRESSURE_FAILURE_REASON;
		const accepted = writeSubagentExitSidecar(sessionFile, sidecar, { supersede: opts?.supersede });

		if (!accepted) return "owned" as const;

		if (!isNormalCompletion) return "accepted" as const;

		appendCompletionEntry(deps, contextPressure);

		return "accepted" as const;
	};
}
