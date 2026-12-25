import { truncateToWidth } from "@earendil-works/pi-tui";
import type { StatusDisplay } from "./subagent-status-display.ts";
import {
	type DisplayCall,
	PREVIEW_LINES,
	INLINE_CALL_WIDTH,
	TAB,
	type Paint,
	icon,
	hint,
	type Bound,
	rowsOf,
	bounded,
	clipLine,
	plainRow,
	plainCode,
	styleCode,
	codePreview,
	textPreview,
	callLanguage,
	inlineCall,
} from "../text/preview-rows.ts";
import { type DisplayJob, jobCommandRows, jobHeadParts } from "../jobs/command/job-row-paint.ts";

function jobOutputBound(paint: Paint) {
	return {
		plainOf: (line: string) => [line],
		styleOf: (shown: string[]) => shown.map((line) => paint.theme.fg("toolOutput", line)),
		keep: "end",
		indent: "  ",
		clip: clipLine,
	} satisfies Bound<string>;
}

function jobOutputLines(job: DisplayJob) {
	return (job.output ?? []).map((line) => line.replace(/\t/g, TAB));
}

function jobRows(jobs: DisplayJob[], paint: Paint) {
	return jobs.flatMap((job) => {
		const lines = [...jobHeadParts(job, paint).rows, ...jobCommandRows(job, paint)];

		lines.push(...textPreview(job.output ?? [], "toolOutput", paint, "end", "  "));

		return lines;
	});
}

function shownCall(call: DisplayCall | undefined) {
	if (!call) return undefined;

	return call.code === undefined && call.path === undefined && (call.text ?? "").trim() === "" ? undefined : call;
}

function summaryTail(display: Extract<StatusDisplay, { kind: "summary" }>, paint: Paint) {
	const { theme } = paint;
	const lines = display.facts === "" ? [] : [theme.fg("dim", display.facts)];

	if (display.failure) lines.push(theme.fg("error", `last failure: ${display.failure}`));

	if (display.reply) lines.push(`${theme.fg("dim", "last reply:")} ${theme.fg("toolOutput", display.reply)}`);

	return lines;
}

function shareRows(demands: number[], rows: number) {
	const given = demands.map(() => 0);
	let left = rows;

	while (left > 0 && given.some((count, index) => count < demands[index])) {
		for (let index = 0; index < demands.length && left > 0; index++) {
			if (given[index] < demands[index]) {
				given[index]++;
				left--;
			}
		}
	}

	return given;
}

// WARNING: each round shrinks the body by at least one row, so a hint whose count gains a digit still finds its room.
const HINT_ROUNDS = 3;

interface Body {
	lines: string[];
	afterCall: number;
}

// WARNING: the collapsed block holds at most PREVIEW_LINES rows at the current width, hint included, and only whole job entries (README: Observing children).
function collapsedBody(
	display: Extract<StatusDisplay, { kind: "summary" }>,
	paint: Paint,
	top: string[],
	budget: number,
) {
	const fit = (line: string) => truncateToWidth(line, paint.width, "…");
	const call = shownCall(display.call);
	const code = call?.code === undefined ? undefined : plainCode(call.code);

	const codeBound = {
		plainOf: plainRow,
		styleOf: (shown: string[]) => styleCode(shown, call ? callLanguage(call) : undefined, paint),
		clip: clipLine,
	} satisfies Bound<string>;

	const jobs = display.jobs ?? [];
	const heads = jobs.map((job) => jobHeadParts(job, paint).rows.map(fit));
	const tail = summaryTail(display, paint).map(fit);
	const fixed = top.length + (call ? 1 : 0) + heads.reduce((sum, head) => sum + head.length, 0) + tail.length;
	const codeRows = code ? rowsOf(code, paint.width).length - 1 : 0;
	const outputRows = jobs.map((job) => rowsOf(jobOutputLines(job), Math.max(1, paint.width - 2)).length);
	const [codeShare, ...outputShares] = shareRows([codeRows, ...outputRows], Math.max(0, budget - fixed));
	const lines = top.map(fit);

	if (call && code) lines.push(...bounded(code, codeBound, paint, 1 + codeShare).rows);
	else if (call) lines.push(inlineCall(call, Math.min(INLINE_CALL_WIDTH, paint.width), paint));
	const afterCall = lines.length;

	const entries = jobs.map((job, index) =>
		heads[index].concat(bounded(jobOutputLines(job), jobOutputBound(paint), paint, outputShares[index]).rows),
	);

	const used = () => lines.length + entries.reduce((sum, entry) => sum + entry.length, 0) + tail.length;

	while (entries.length > 0 && used() > budget) entries.pop();
	lines.push(...entries.flat(), ...tail);

	if (lines.length > budget) lines.length = Math.max(0, budget);

	return { lines, afterCall } satisfies Body;
}

function physical(lines: string[], paint: Paint) {
	return rowsOf(lines, paint.width).length;
}

function plainHighlight(code: string) {
	return code.split("\n");
}

// WARNING: the hint counts the rows Ctrl+O adds at this width and takes its own wrapped height; rows are measured unhighlighted, so code is highlighted once.
function collapsedSummary(display: Extract<StatusDisplay, { kind: "summary" }>, paint: Paint, top: string[]) {
	const soFar = display.output?.lines.length ?? 0;
	const measure = { ...paint, highlight: plainHighlight };
	const open = { ...measure, expanded: true };
	const all = physical(expandedSummary(display, open, top), paint);
	const withoutOutput = physical(expandedSummary({ ...display, output: undefined }, open, top), paint);
	let reserved = 0;

	for (let round = 0; ; round++) {
		const shown = physical(collapsedBody(display, measure, top, PREVIEW_LINES - reserved).lines, paint);
		const onlyOutput = withoutOutput === shown && soFar > 0;

		if (!onlyOutput && all <= shown) return collapsedBody(display, paint, top, PREVIEW_LINES - reserved).lines;

		const line = onlyOutput
			? hint(paint, soFar, `${soFar === 1 ? "line" : "lines"} of output so far`)
			: hint(paint, all - shown, "more lines");

		const height = physical([line], paint);

		if (shown + height <= PREVIEW_LINES || round === HINT_ROUNDS) {
			const body = collapsedBody(display, paint, top, PREVIEW_LINES - reserved);

			return onlyOutput
				? [...body.lines.slice(0, body.afterCall), line, ...body.lines.slice(body.afterCall)]
				: [...body.lines, line];
		}

		reserved = Math.max(reserved + 1, height);
	}
}

function expandedSummary(display: Extract<StatusDisplay, { kind: "summary" }>, paint: Paint, top: string[]) {
	const { theme } = paint;
	const lines = [...top];
	const call = shownCall(display.call);

	if (call) {
		if (call.code !== undefined) lines.push(...codePreview(call.code, callLanguage(call), paint));
		else lines.push(inlineCall(call, INLINE_CALL_WIDTH, paint));
	}

	const output = display.output?.lines ?? [];

	if (output.length > 0) lines.push(theme.fg("muted", "output so far:"), ...textPreview(output, "toolOutput", paint));

	if (display.jobs) lines.push(...jobRows(display.jobs, paint));

	return [...lines, ...summaryTail(display, paint)];
}

export function renderSummary(
	display: Extract<StatusDisplay, { kind: "summary" }>,
	paint: Paint,
	who: string | undefined,
) {
	const { theme } = paint;
	const top: string[] = [];

	if (who !== undefined && who !== display.name) top.push(theme.fg("accent", theme.bold(display.name)));
	top.push(`${icon(display.state, theme)} ${display.headline}`);

	return paint.expanded ? expandedSummary(display, paint, top) : collapsedSummary(display, paint, top);
}
