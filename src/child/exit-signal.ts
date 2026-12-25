import { childSessionFile } from "../launch/child-launch-env.ts";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { writeSubagentExitSidecar } from "../session/exit-sidecar.ts";
import type { JsonObject } from "../session/session-json.ts";
import { type SubagentContextUsage, usableContextUsage } from "./context-usage.ts";

export const SUBAGENT_COMPLETION_ENTRY = "pi-subagent-completion";

export const SUBAGENT_CONTEXT_PRESSURE_REASON = "context-pressure";

const SUBAGENT_CONTEXT_PRESSURE_FAILURE_REASON = "context-pressure-failure";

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
	write: (payload: JsonObject, opts?: { supersede?: boolean }) => "accepted" | "owned" | "no-session";
	finish: (ctx: ShutdownContext) => void;
	fail: (ctx: ShutdownContext, error: RunError) => void;
	recordShutdown: (unresolvedError: RunError | null) => void;
	outputTokens: () => number;
}

function errorPayload({ errorMessage, stopReason }: RunError) {
	return { type: "error", errorMessage, stopReason };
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

	function completionReason(type: JsonObject["type"], decidedByChild: boolean) {
		if (!deps.hasDeliveredFinalWarning()) return undefined;

		if (type === "error") return SUBAGENT_CONTEXT_PRESSURE_FAILURE_REASON;

		return type === "done" && decidedByChild ? SUBAGENT_CONTEXT_PRESSURE_REASON : undefined;
	}

	function record(payload: JsonObject, supersede: boolean, decidedByChild: boolean) {
		const sessionFile = childSessionFile();

		if (!sessionFile) return "no-session" as const;
		const reason = completionReason(payload.type, decidedByChild);

		// WARNING: the usage report first, and its failure never stops the outcome: a parent that sees the outcome collects at once (ADR 0010).
		try {
			deps.flushRunUsage();
		} catch {}

		const sidecar: JsonObject = { ...payload, outputTokens };

		if (finalUsage) {
			sidecar.contextTokens = finalUsage.tokens;
			sidecar.contextWindow = finalUsage.contextWindow;
		}

		if (reason) sidecar.completionReason = reason;

		if (!writeSubagentExitSidecar(sessionFile, sidecar, { supersede })) return "owned" as const;

		if (payload.type === "done") {
			// WARNING: the outcome is published by now: a marker that cannot be written must not keep the session from closing.
			try {
				pi.appendEntry(SUBAGENT_COMPLETION_ENTRY, { reason: reason ?? "normal" });
			} catch {}
		}

		return "accepted" as const;
	}

	return {
		write: (payload, opts?) => record(payload, opts?.supersede === true, true),
		finish(ctx) {
			record({ type: "done" }, true, true);
			requestShutdown(ctx);
		},
		fail(ctx, error) {
			record(errorPayload(error), false, true);
			requestShutdown(ctx);
		},
		recordShutdown: (unresolvedError: RunError | null) => {
			record(unresolvedError ? errorPayload(unresolvedError) : { type: "done" }, false, false);
		},
		outputTokens: () => outputTokens,
	} satisfies ExitSignal;
}
