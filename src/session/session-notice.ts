import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { traceSubagentLaunch } from "../trace.ts";

type NoticeContext = Pick<ExtensionContext, "hasUI" | "ui">;

type NoticeLevel = "info" | "warning" | "error";

export type Warn = (message: string) => void;

export type SweepNotify = (message: string, level: NoticeLevel) => void;

export function showSessionNotice(
	ctx: Pick<ExtensionContext, "ui">,
	message: string,
	level: NoticeLevel,
	source: string,
) {
	try {
		ctx.ui.notify(message, level);

		return true;
	} catch (error) {
		traceSubagentLaunch(`${source}.notice-undelivered`, { message, level, error: String(error) });

		return false;
	}
}

function warnOnConsole(warn: Warn, message: string) {
	warn(`[pi-subagents] ${message}`);
}

export function warnOperator(ctx: NoticeContext, warn: Warn, message: string, source: string) {
	if (!ctx.hasUI || !showSessionNotice(ctx, message, "warning", source)) warnOnConsole(warn, message);
}

// WARNING: a sweep can end after its session did, and Pi refuses that session's context: such a notice goes to the trace log only.
export function sweepNotifier(ctx: NoticeContext, warn: Warn, source: string) {
	const notify: SweepNotify = (message, level) => {
		if (ctx.hasUI) showSessionNotice(ctx, message, level, source);
		else warnOnConsole(warn, message);
	};

	return notify;
}
