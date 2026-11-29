import { truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";
import type { DisplayCall, DisplayJob, StatusDisplay } from "./subagent-status-display.ts";
import {
	PREVIEW_LINES,
	ROW_CALL_WIDTH,
	INLINE_CALL_WIDTH,
	MIN_HEADER_CALL_WIDTH,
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
	codeLines,
	styleCode,
	codePreview,
	textPreview,
	callLanguage,
	oneLine,
	inlineCall,
} from "./subagent-status-paint.ts";

function jobHead(job: DisplayJob, paint: Paint) {
	const { theme } = paint;
	const command = job.call.code ?? "";
	const head = `${icon(job.state, theme)} ${theme.fg("toolTitle", `job ${job.id}`)}`;
	const room = Math.min(ROW_CALL_WIDTH, paint.width - visibleWidth(head) - visibleWidth(job.note) - 4);

	const inline =
		room < MIN_HEADER_CALL_WIDTH ? "" : (codeLines(oneLine(command, room), job.call.language, paint)[0] ?? "");

	return `${head}  ${inline === "" ? "" : `${inline}  `}${theme.fg("dim", job.note)}`;
}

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
		const command = job.call.code ?? "";
		const lines = [jobHead(job, paint)];

		if (paint.expanded && command.trimEnd().includes("\n")) {
			lines.push(...codeLines(command, job.call.language, paint).map((line) => `  ${line}`));
		}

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

// WARNING: the collapsed block holds at most PREVIEW_LINES rows at the current width, hint included (README: Observing children).
function collapsedSummary(display: Extract<StatusDisplay, { kind: "summary" }>, paint: Paint, top: string[]) {
	const fit = (line: string) => truncateToWidth(line, paint.width, "…");
	const call = shownCall(display.call);
	const code = call?.code === undefined ? undefined : plainCode(call.code);

	const codeBound = {
		plainOf: plainRow,
		styleOf: (shown: string[]) => styleCode(shown, call ? callLanguage(call) : undefined, paint),
		clip: clipLine,
	} satisfies Bound<string>;

	const jobs = display.jobs ?? [];
	const tail = summaryTail(display, paint).map(fit);
	const fixed = top.length + (call ? 1 : 0) + jobs.length + tail.length;
	const codeRows = code ? rowsOf(code, paint.width).length - 1 : 0;
	const outputRows = jobs.map((job) => rowsOf(jobOutputLines(job), Math.max(1, paint.width - 2)).length);
	const demands = [codeRows, ...outputRows];
	const soFar = display.output?.lines.length ?? 0;
	const wanted = demands.reduce((sum, count) => sum + count, 0);
	const room = PREVIEW_LINES - fixed - (soFar > 0 || wanted > PREVIEW_LINES - fixed ? 1 : 0);
	const [codeShare, ...outputShares] = shareRows(demands, Math.max(0, room));
	let hidden = 0;
	const lines = top.map(fit);

	if (call && code) {
		const shown = bounded(code, codeBound, paint, 1 + codeShare);
		lines.push(...shown.rows);
		hidden += shown.hidden;
	} else if (call) lines.push(inlineCall(call, Math.min(INLINE_CALL_WIDTH, paint.width), paint));
	const afterCall = lines.length;

	jobs.forEach((job, index) => {
		lines.push(fit(jobHead(job, paint)));
		const shown = bounded(jobOutputLines(job), jobOutputBound(paint), paint, outputShares[index]);
		lines.push(...shown.rows);
		hidden += shown.hidden;
	});
	lines.push(...tail);

	if (lines.length + (hidden + soFar > 0 ? 1 : 0) > PREVIEW_LINES) {
		hidden += lines.length - (PREVIEW_LINES - 1);
		lines.length = PREVIEW_LINES - 1;
	}

	if (hidden === 0 && soFar > 0) {
		lines.splice(afterCall, 0, hint(paint, soFar, `${soFar === 1 ? "line" : "lines"} of output so far`));

		return lines;
	}

	return hidden + soFar > 0 ? [...lines, hint(paint, hidden + soFar, "more lines")] : lines;
}

export function renderSummary(
	display: Extract<StatusDisplay, { kind: "summary" }>,
	paint: Paint,
	who: string | undefined,
) {
	const { theme } = paint;
	const lines: string[] = [];

	if (who !== undefined && who !== display.name) lines.push(theme.fg("accent", theme.bold(display.name)));
	lines.push(`${icon(display.state, theme)} ${display.headline}`);

	if (!paint.expanded) return collapsedSummary(display, paint, lines);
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
