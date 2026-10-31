import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { WidgetThemeLike } from "../types.ts";
import { type BackgroundJob, listJobs, subscribeJobs } from "./background-jobs.ts";
import { formatElapsed } from "./elapsed-format.ts";

/**
 * The running background jobs, above the editor (ADR 0008). A session whose model waits for a job's exit message
 * looks idle; this widget shows what still runs: one line per job with its id, elapsed time and command. It is
 * cleared when no job runs, and only the TUI gets it. The elapsed times refresh every second while a job runs, on an
 * unreferenced timer. It renders from the job registry's notification, so a render that fails is reported once and
 * ends the widget's drawing for the rest of the session, after clearing a widget an earlier render showed: it must
 * never break the start or the end of a job, and never show a job after its end.
 */

const WIDGET_KEY = "background-jobs";

const REFRESH_MS = 1000;

/** Characters of a job's command the widget shows; a longer command is shortened with an ellipsis. */
const COMMAND_WIDTH = 72;

const MS_PER_SECOND = 1000;

function shorten(command: string): string {
	const line = command.replace(/\s+/g, " ").trim();

	return line.length <= COMMAND_WIDTH ? line : line.slice(0, COMMAND_WIDTH - 1) + "…";
}

/** The widget's lines for the jobs that run at `now`; none when no job runs. */
export function jobWidgetLines(theme: WidgetThemeLike, jobs: readonly BackgroundJob[], now: number): string[] {
	const running = jobs.filter((job) => job.state === "running");

	if (running.length === 0) return [];

	const header =
		theme.fg("accent", "●") +
		" " +
		theme.fg("accent", "Background jobs") +
		theme.fg("dim", " · " + running.length + " running");

	return [
		header,
		...running.map(
			(job) =>
				"  " +
				theme.fg("muted", job.id) +
				"  " +
				theme.fg("dim", formatElapsed((now - job.startedAt) / MS_PER_SECOND)) +
				"  " +
				theme.fg("dim", shorten(job.command)),
		),
	];
}

export function installJobWidget(pi: ExtensionAPI): void {
	let ctx: ExtensionContext | undefined;
	let timer: ReturnType<typeof setInterval> | undefined;
	let unsubscribe: (() => void) | undefined;
	let shown = false;

	const stopRefresh = () => {
		clearInterval(timer);
		timer = undefined;
	};

	const stopDrawing = () => {
		stopRefresh();
		unsubscribe?.();
		unsubscribe = undefined;
	};

	const draw = (current: ExtensionContext) => {
		if (!listJobs().some((job) => job.state === "running")) {
			stopRefresh();

			if (shown) current.ui.setWidget(WIDGET_KEY, undefined);
			shown = false;

			return;
		}

		// SAFETY: as in widget.ts, the SDK theme's fg accepts its ThemeColor names; this widget passes only
		// "accent", "dim" and "muted", all ThemeColor members.
		const theme = current.ui.theme as WidgetThemeLike;

		current.ui.setWidget(WIDGET_KEY, jobWidgetLines(theme, listJobs(), Date.now()), { placement: "aboveEditor" });
		shown = true;

		if (!timer) {
			timer = setInterval(render, REFRESH_MS);
			timer.unref();
		}
	};

	/** Clears a widget an earlier draw showed; returns what the failure report adds when that fails too. */
	const clearAfterFailure = (current: ExtensionContext): string => {
		if (!shown) return "";
		shown = false;

		try {
			current.ui.setWidget(WIDGET_KEY, undefined);

			return "";
		} catch (error) {
			return `; clearing it failed too: ${error instanceof Error ? error.message : String(error)}`;
		}
	};

	const render = () => {
		if (!ctx?.hasUI || ctx.mode !== "tui") return;
		const current = ctx;

		try {
			draw(current);
		} catch (error) {
			stopDrawing();
			console.error(
				`[pi-subagents] the background jobs widget could not be drawn: ${error instanceof Error ? error.message : String(error)}${clearAfterFailure(current)}`,
			);
		}
	};

	pi.on("session_start", (_event, startCtx) => {
		ctx = startCtx;
		unsubscribe?.();
		unsubscribe = subscribeJobs(render);
		render();
	});

	pi.on("session_shutdown", () => {
		stopDrawing();
		ctx = undefined;
		shown = false;
	});
}
