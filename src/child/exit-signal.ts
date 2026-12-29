import { childName, childSessionFile, launchedTimeouts } from "../launch-contract/child-launch-env.ts";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import {
	SUBAGENT_COMPLETION_ENTRY,
	SUBAGENT_CONTEXT_PRESSURE_FAILURE_REASON,
	SUBAGENT_CONTEXT_PRESSURE_REASON,
} from "../session/completion-reason.ts";
import {
	type SubagentExitOutcome,
	type SubagentExitRecord,
	writeSubagentExitSidecar,
} from "../session/exit-sidecar.ts";
import { type SubagentContextUsage, usableContextUsage } from "./context-usage.ts";

export type ShutdownContext = { shutdown: () => void };

export interface RunError {
	errorMessage: string;
	stopReason: "error" | "toolUse";
}

export interface ExitSignalDeps {
	hasDeliveredFinalWarning(): boolean;
	flushRunUsage(): void;
}

export interface ExitSignal {
	write: (outcome: SubagentExitOutcome, opts?: { supersede?: boolean }) => "accepted" | "owned" | "no-session";
	finish: (ctx: ShutdownContext, openQuestion?: string) => void;
	fail: (ctx: ShutdownContext, error: RunError) => void;
	recordShutdown: (unresolvedError: RunError | null) => void;
}

function errorOutcome({ errorMessage, stopReason }: RunError) {
	return { type: "error", errorMessage, stopReason } satisfies SubagentExitOutcome;
}

export function requestShutdown(ctx: ShutdownContext) {
	setTimeout(() => {
		// WARNING: Pi can replace the session before this timer fires; its stale context then throws, and the session it named has ended already.
		try {
			ctx.shutdown();
		} catch {}
	}, 0);
}

export function installExitSignal(pi: ExtensionAPI, deps: ExitSignalDeps) {
	let outputTokens = 0;
	let finalUsage: SubagentContextUsage | undefined;

	pi.on("message_end", (event, ctx) => {
		const message = event.message;

		if (message.role !== "assistant" || !message.usage) return;
		outputTokens += message.usage.output;
		finalUsage = usableContextUsage(ctx) ?? finalUsage;
	});

	function completionReason(type: SubagentExitOutcome["type"], decidedByChild: boolean) {
		if (!deps.hasDeliveredFinalWarning()) return undefined;

		if (type === "error") return SUBAGENT_CONTEXT_PRESSURE_FAILURE_REASON;

		return type === "done" && decidedByChild ? SUBAGENT_CONTEXT_PRESSURE_REASON : undefined;
	}

	function record(
		outcome: SubagentExitOutcome,
		supersede: boolean,
		decidedByChild: boolean,
		completed = outcome.type === "done",
	) {
		const sessionFile = childSessionFile();

		if (!sessionFile) return "no-session" as const;
		const reason = completionReason(completed ? "done" : outcome.type, decidedByChild);

		// WARNING: the usage report first, and its failure never stops the outcome: a parent that sees the outcome collects at once (ADR 0010).
		try {
			deps.flushRunUsage();
		} catch {}

		const sidecar: SubagentExitRecord = { ...outcome, outputTokens };

		// WARNING: only the end of a run with a time limit is judged by its time (decideReportPhase in run-result.ts).
		if (launchedTimeouts().timeoutSeconds !== null) sidecar.endedAt = Date.now();

		if (finalUsage) {
			sidecar.contextTokens = finalUsage.tokens;
			sidecar.contextWindow = finalUsage.contextWindow;
		}

		if (reason) sidecar.completionReason = reason;

		if (!writeSubagentExitSidecar(sessionFile, sidecar, { supersede })) return "owned" as const;

		if (completed) {
			// WARNING: the outcome is published by now: a marker that cannot be written must not keep the session from closing.
			try {
				pi.appendEntry(SUBAGENT_COMPLETION_ENTRY, { reason: reason ?? "normal" });
			} catch {}
		}

		return "accepted" as const;
	}

	return {
		write: (outcome, opts?) => record(outcome, opts?.supersede === true, true),
		// WARNING: a question that a report phase left open travels in the record of a question; the parent adds it to the completed report (ADR 0006), so the session is marked as completed here too.
		finish: (ctx: ShutdownContext, openQuestion?: string) => {
			if (openQuestion === undefined) record({ type: "done" }, true, true);
			else record({ type: "ping", name: childName(), message: openQuestion }, true, true, true);
			requestShutdown(ctx);
		},
		fail(ctx, error) {
			record(errorOutcome(error), false, true);
			requestShutdown(ctx);
		},
		recordShutdown: (unresolvedError: RunError | null) => {
			record(unresolvedError ? errorOutcome(unresolvedError) : { type: "done" }, false, false);
		},
	} satisfies ExitSignal;
}
