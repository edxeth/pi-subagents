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
		traceUndelivered(message, level, source, String(error));

		return false;
	}
}

function traceUndelivered(message: string, level: NoticeLevel, source: string, reason: string) {
	traceSubagentLaunch(`${source}.notice-undelivered`, { message, level, error: reason });
}

function warnOnConsole(warn: Warn, message: string) {
	warn(`[pi-subagents] ${message}`);
}

export function warnOperator(ctx: NoticeContext, warn: Warn, message: string, source: string) {
	try {
		if (ctx.hasUI && showSessionNotice(ctx, message, "warning", source)) return;
	} catch (error) {
		traceUndelivered(message, "warning", source, String(error));
	}

	warnOnConsole(warn, message);
}

// WARNING: a sweep can end after its session did, and Pi then refuses every read of that session's context, `hasUI` too: such a notice goes to the trace log only.
export function sweepNotifier(ctx: NoticeContext, warn: Warn, source: string) {
	const notify: SweepNotify = (message, level) => {
		let hasUI: boolean;

		try {
			hasUI = ctx.hasUI;
		} catch (error) {
			traceUndelivered(message, level, source, String(error));

			return;
		}

		if (hasUI) showSessionNotice(ctx, message, level, source);
		else warnOnConsole(warn, message);
	};

	return notify;
}
