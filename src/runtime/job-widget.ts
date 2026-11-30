import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";
import { shownTitle } from "../tools/job-title.ts";
import type { WidgetThemeLike } from "../types.ts";
import { type BackgroundJob, listJobs, subscribeJobs } from "./background-jobs.ts";
import { escapeControl } from "./document-pages.ts";
import { formatElapsed } from "./elapsed-format.ts";

const WIDGET_KEY = "background-jobs";

const REFRESH_MS = 1000;

const MS_PER_SECOND = 1000;

// WARNING: README (Background jobs panel) promises at most this many job rows, the newest, as the subagent widget shows 2 agents.
const SHOWN_JOBS = 2;

const INDENT = "  ";

const GAP = "  ";

const MIN_TITLE_CELLS = 12;

// WARNING: Pi pads a widget's string lines by one column on each side; this panel draws itself and pads the same.
const PADDING_X = 1;

const ESC = String.fromCharCode(27);

function cut(text: string, cells: number) {
	return visibleWidth(text) <= cells
		? text
		: truncateToWidth(text, Math.max(1, cells), "…").replaceAll(`${ESC}[0m`, "");
}

// WARNING: the one place that words the row for the jobs left out; a later /jobs overlay names its shortcut here.
function moreText(more: number) {
	return `... (+${more} more ${more === 1 ? "job" : "jobs"} — Alt+J to show all)`;
}

const panelHolds = new Set<object>();

// WARNING: README (/jobs overlay): the panel is hidden while the overlay is open; the returned function shows it again.
export function hideJobPanel() {
	const hold = {};

	panelHolds.add(hold);

	return () => {
		panelHolds.delete(hold);
	};
}

function labelOf(job: BackgroundJob) {
	return job.title === undefined
		? { text: escapeControl(job.command.replace(/\s+/g, " ").trim()), tone: "dim" }
		: { text: shownTitle(job.title), tone: "muted" };
}

function columnWidth(texts: string[], cap: number) {
	return Math.max(1, Math.min(cap, Math.max(...texts.map((text) => visibleWidth(text)))));
}

// WARNING: README (Background jobs panel): the title column takes what the id and the time leave; under 12 cells for a title, the id column goes.
function jobRows(theme: WidgetThemeLike, shown: readonly BackgroundJob[], now: number, width: number) {
	const labels = shown.map(labelOf);
	const elapsed = shown.map((job) => formatElapsed((now - job.startedAt) / MS_PER_SECOND));
	const ids = Math.max(...shown.map((job) => visibleWidth(job.id)));
	const times = GAP.length + Math.max(...elapsed.map((text) => visibleWidth(text)));
	const widest = Math.max(...labels.map((label) => visibleWidth(label.text)));
	const withIds = width - INDENT.length - GAP.length - ids - times;
	const showIds = withIds >= Math.min(MIN_TITLE_CELLS, widest);

	const column = columnWidth(
		labels.map((label) => label.text),
		showIds ? withIds : width - INDENT.length - times,
	);

	return shown.map((job, index) => {
		const label = cut(labels[index].text, column);
		const pad = " ".repeat(Math.max(0, column - visibleWidth(label)));
		const id = showIds ? `${GAP}${theme.fg("dim", job.id.padEnd(ids))}` : "";
		const row = `${INDENT}${theme.fg(labels[index].tone, label)}${pad}${id}${GAP}${theme.fg("dim", elapsed[index])}`;

		return cut(row, width);
	});
}

export function jobWidgetLines(theme: WidgetThemeLike, jobs: readonly BackgroundJob[], now: number, width: number) {
	const running = jobs.filter((job) => job.state === "running");

	if (running.length === 0) return [];
	const shown = running.slice(-SHOWN_JOBS);
	const more = running.length - shown.length;

	const header =
		theme.fg("accent", "●") +
		" " +
		theme.fg("accent", "Background jobs") +
		theme.fg("dim", " · " + running.length + " running");

	const rest = more === 0 ? [] : [cut(theme.fg("dim", `${INDENT}${moreText(more)}`), width)];

	return [cut(header, width), ...jobRows(theme, shown, now, width), ...rest];
}

export function installJobWidget(pi: ExtensionAPI) {
	let ctx: ExtensionContext | undefined;
	let timer: ReturnType<typeof setInterval> | undefined;
	let unsubscribe: (() => void) | undefined;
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
	};

	const draw = (current: ExtensionContext) => {
		if (!listJobs().some((job) => job.state === "running")) {
			stopRefresh();

			if (shown) current.ui.setWidget(WIDGET_KEY, undefined);
			shown = false;

			return;
		}

		// WARNING: SAFETY: the SDK theme's fg accepts its ThemeColor names; this widget passes only "accent", "dim" and "muted".
		const theme = current.ui.theme as WidgetThemeLike;

		const jobs = listJobs();
		const now = Date.now();
		const pad = " ".repeat(PADDING_X);

		const panel = () => ({
			render: (width: number) => {
				if (failed || panelHolds.size > 0) return [];

				try {
					return jobWidgetLines(theme, jobs, now, Math.max(1, width - 2 * PADDING_X)).map((line) => `${pad}${line}`);
				} catch (error) {
					fail(current, error instanceof Error ? error.message : String(error));

					return [];
				}
			},
			invalidate() {},
		});

		current.ui.setWidget(WIDGET_KEY, panel, { placement: "aboveEditor" });
		shown = true;

		if (!timer) {
			timer = setInterval(render, REFRESH_MS);
			timer.unref();
		}
	};

	const clearAfterFailure = (current: ExtensionContext) => {
		if (!shown) return "";
		shown = false;

		try {
			current.ui.setWidget(WIDGET_KEY, undefined);

			return "";
		} catch (error) {
			return `; clearing it failed too: ${error instanceof Error ? error.message : String(error)}`;
		}
	};

	const fail = (current: ExtensionContext, problem: string) => {
		if (failed) return;
		failed = true;
		stopDrawing();
		console.error(
			`[pi-subagents] the background jobs widget could not be drawn: ${problem}${clearAfterFailure(current)}`,
		);
	};

	const render = () => {
		if (failed || !ctx?.hasUI || ctx.mode !== "tui") return;
		const current = ctx;

		try {
			draw(current);
		} catch (error) {
			fail(current, error instanceof Error ? error.message : String(error));
		}
	};

	pi.on("session_start", (_event, startCtx) => {
		ctx = startCtx;
		failed = false;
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
