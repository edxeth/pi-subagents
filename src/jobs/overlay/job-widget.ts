import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { visibleWidth } from "@earendil-works/pi-tui";
import { shownTitle } from "../../text/job-title.ts";
import { type BackgroundJob, listJobs, subscribeJobs } from "../background-jobs.ts";
import { cutStyledToCells, cutToCells } from "../../text/cell-fit.ts";
import { isCoordinatorOnlyTurnStop } from "../../child-run/coordinator-turn-stop.ts";
import { shortcutLabel } from "../../keybindings/extension-keybindings.ts";
import { jobsBusySince } from "../../panel/busy-span.ts";
import { runningTime } from "../job-note.ts";
import { escapeControl } from "../../text/document-pages.ts";
import { installPanelCollapse, type PanelCollapse, panelCollapse } from "../../panel/panel-collapse.ts";
import {
	type PanelPalette,
	panelPalette,
	SEPARATOR,
	WORKING_MARK,
	type WidgetThemeLike,
} from "../../panel/panel-palette.ts";
import { formatElapsedSince } from "../../text/elapsed-format.ts";
import { cellsBesideStopMark, withStopMark } from "../../panel/stop-mark.ts";
import { createWidgetSlot } from "../../panel/widget-slot.ts";

export const JOBS_COMMAND = "jobs";

const REFRESH_MS = 1000;

// WARNING: docs/background-jobs.md promises at most this many job rows, the newest, as the subagent widget shows 2 agents.
const SHOWN_JOBS = 2;

const MIN_TITLE_CELLS = 12;

// WARNING: Pi pads a widget's string lines by one column on each side; this panel draws itself and pads the same.
const PADDING_X = 1;

function moreText(more: number) {
	return `... (+${more} more ${more === 1 ? "job" : "jobs"} — ${shortcutLabel("jobs.list.toggle") ?? `/${JOBS_COMMAND}`} to show all)`;
}

type OpenJobStop = (ctx: ExtensionContext, id: string) => void;

let openJobStop: OpenJobStop | undefined;

// WARNING: the rows show [x] only once /jobs, which owns the stop form, has registered here.
export function openJobStopWith(open: OpenJobStop) {
	openJobStop = open;
}

const panelHolds = new Set<object>();

// WARNING: the panel is hidden while the overlay is open; the returned function shows it again.
export function hideJobPanel() {
	const hold = {};

	panelHolds.add(hold);

	return () => {
		panelHolds.delete(hold);
	};
}

// WARNING: DESIGN.md (Typography): a title is bold, a command (a job without a title) regular.
function labelOf(job: BackgroundJob) {
	return job.title === undefined
		? { text: escapeControl(job.command.replace(/\s+/g, " ").trim()), bold: false }
		: { text: shownTitle(job.title), bold: true };
}

// WARNING: the title takes what the id and the time leave; under 12 cells for a title, the id goes.
function jobRows(palette: PanelPalette, shown: readonly BackgroundJob[], now: number, width: number) {
	return shown.map((job, index) => {
		const connector = index === shown.length - 1 ? "└─" : "├─";
		const lead = `${palette.secondary(connector)} ${palette.accent(WORKING_MARK, true)} `;
		const label = labelOf(job);
		const elapsed = runningTime(job, now);
		const time = `${SEPARATOR}${elapsed}`;
		const id = `${SEPARATOR}${job.id}`;
		const room = width - visibleWidth(`${connector} ${WORKING_MARK} `) - visibleWidth(time);
		const withId = room - visibleWidth(id);
		const showId = withId >= Math.min(MIN_TITLE_CELLS, visibleWidth(label.text));
		const title = cutToCells(label.text, Math.max(1, showId ? withId : room));
		const facts = `${palette.secondary(`${showId ? id : ""}${SEPARATOR}`)}${palette.text(elapsed)}`;
		const row = `${lead}${palette.text(title, label.bold)}${facts}`;

		return cutStyledToCells(row, width);
	});
}

function shownJobs(jobs: readonly BackgroundJob[]) {
	return jobs.filter((job) => job.state === "running").slice(-SHOWN_JOBS);
}

export function jobWidgetLines(
	theme: WidgetThemeLike,
	jobs: readonly BackgroundJob[],
	now: number,
	width: number,
	collapsed = false,
	stoppable = false,
) {
	const running = jobs.filter((job) => job.state === "running");
	const busySince = jobsBusySince(jobs);

	if (busySince === undefined) return [];
	const shown = shownJobs(jobs);
	const more = running.length - shown.length;

	const palette = panelPalette(theme, "jobs");
	const facts = [`${running.length} running`, formatElapsedSince(busySince, now)];
	const top = palette.heading("Jobs", facts, collapsed, width);

	// WARNING: a collapsed panel keeps only its header and drops the rows and the row for the rest; a narrow width cuts the header, not the mark.
	if (collapsed) return [top];

	const rest = more === 0 ? [] : [palette.secondary(cutToCells(moreText(more), width))];

	const rows = stoppable
		? jobRows(palette, shown, now, cellsBesideStopMark(width)).map((row) => withStopMark(row, width, palette))
		: jobRows(palette, shown, now, width);

	return [top, ...rows, ...rest];
}

export function installJobWidget(pi: ExtensionAPI, collapse: PanelCollapse = panelCollapse) {
	let ctx: ExtensionContext | undefined;
	let timer: ReturnType<typeof setInterval> | undefined;
	let unsubscribe: (() => void) | undefined;
	let unwatchCollapse: (() => void) | undefined;
	// WARNING: the job of each row under the heading as last drawn, so a click stops what the operator saw.
	let drawnJobs: string[] = [];

	const slot = createWidgetSlot("jobs", {
		onToggleClick: () => {
			if (ctx) collapse.toggle("jobs", ctx.ui);
		},
		stopAt: (row) => drawnJobs[row - 1],
		onStopClick: (id) => {
			if (ctx) openJobStop?.(ctx, id);
		},
	});

	let shown = false;
	let failed = false;

	const stopRefresh = () => {
		clearInterval(timer);
		timer = undefined;
	};

	const stopDrawing = () => {
		stopRefresh();
		unsubscribe?.();
		unsubscribe = undefined;
		unwatchCollapse?.();
		unwatchCollapse = undefined;
	};

	const draw = (current: ExtensionContext) => {
		if (!listJobs().some((job) => job.state === "running")) {
			stopRefresh();

			if (shown) slot.clear();
			shown = false;

			return;
		}

		// WARNING: SAFETY: the SDK theme's fg and style accept its ThemeColor and ThemeBg names; this widget colors only through panel-palette.ts, which passes the Pi theme tokens it lists (toneTokens, TINT_BASE) and colors mixed from them.
		const theme = current.ui.theme as WidgetThemeLike;

		const jobs = listJobs();
		const now = Date.now();
		const pad = " ".repeat(PADDING_X);

		const panel = (width: number, clickable: boolean) => {
			drawnJobs = [];

			if (failed || panelHolds.size > 0) return [];

			try {
				const lines = jobWidgetLines(
					theme,
					jobs,
					now,
					Math.max(1, width - 2 * PADDING_X),
					collapse.isCollapsed("jobs"),
					clickable && openJobStop !== undefined,
				);

				if (!collapse.isCollapsed("jobs")) drawnJobs = shownJobs(jobs).map((job) => job.id);

				return lines.map((line) => `${pad}${line}`);
			} catch (error) {
				fail(error instanceof Error ? error.message : String(error));

				return [];
			}
		};

		slot.show(current.ui, panel);
		shown = true;

		if (!timer) {
			timer = setInterval(render, REFRESH_MS);
			timer.unref();
		}
	};

	const clearAfterFailure = () => {
		if (!shown) return "";
		shown = false;

		try {
			slot.clear();

			return "";
		} catch (error) {
			return `; clearing it failed too: ${error instanceof Error ? error.message : String(error)}`;
		}
	};

	const fail = (problem: string) => {
		if (failed) return;
		failed = true;
		stopDrawing();
		console.error(`[pi-subagents] the background jobs widget could not be drawn: ${problem}${clearAfterFailure()}`);
	};

	const render = () => {
		if (failed || !ctx?.hasUI || ctx.mode !== "tui") return;
		const current = ctx;

		try {
			draw(current);
		} catch (error) {
			fail(error instanceof Error ? error.message : String(error));
		}
	};

	installPanelCollapse(pi, "jobs", collapse);

	pi.on("session_start", (_event, startCtx) => {
		ctx = startCtx;
		failed = false;
		shown = false;
		slot.forget();
		unsubscribe?.();
		unsubscribe = subscribeJobs(render);
		unwatchCollapse?.();
		unwatchCollapse = collapse.watch("jobs", () => {
			render();

			return shown && !failed && panelHolds.size === 0;
		});
		render();
	});

	// WARNING: Pi also emits session_shutdown for the coordinator-only turn stop, after which the session lives on and its jobs keep running.
	pi.on("session_shutdown", (event) => {
		if (isCoordinatorOnlyTurnStop(event)) return;
		stopDrawing();
		ctx = undefined;
		shown = false;
		slot.forget();
	});
}
