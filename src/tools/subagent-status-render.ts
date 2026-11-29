import {
	type AgentToolResult,
	getLanguageFromPath,
	highlightCode,
	type KeybindingHints,
	type Theme,
	type ToolRenderResultOptions,
} from "@earendil-works/pi-coding-agent";
import { type Component, Text, truncateToWidth, visibleWidth, wrapTextWithAnsi } from "@earendil-works/pi-tui";
import {
	CUT_NOTE,
	type DisplayCall,
	type DisplayJob,
	type DisplayRosterRow,
	type DisplayState,
	type DisplayStep,
	type StatusDetails,
	type StatusDisplay,
} from "./subagent-status-display.ts";
import type { StatusParams } from "./subagent-status-request.ts";
import { safeDisplay, untrustedText } from "./subagent-status-safe-display.ts";

export const PREVIEW_LINES = 10;

const ROW_CALL_WIDTH = 56;

const INLINE_CALL_WIDTH = 80;

const TOOL_NAME_WIDTH = 10;

const MIN_HEADER_CALL_WIDTH = 12;

const PADDING_X = 2;

const TAB = "   ";

// WARNING: a stand-in for the cut marker among escaped lines; escaped text never holds a NUL, so it cannot collide.
const CUT_ROW = "\u0000cut";

export type Highlight = (code: string, language: string) => string[];

type RenderContext = Pick<KeybindingHints, "keyHint"> & { args?: StatusParams; lastComponent?: Component | undefined };

interface Paint {
	theme: Theme;
	highlight: Highlight;
	expanded: boolean;
	keyHint: KeybindingHints["keyHint"];
	width: number;
}

function searchText(search: string) {
	return search.startsWith("(?i)") ? `/${search.slice(4)}/i` : `/${search}/`;
}

function viewHint(args: StatusParams) {
	const parts: string[] = [];

	if (args.steps !== undefined) parts.push(`steps ${args.steps}`);

	if (args.open !== undefined)
		parts.push(/^(job )?j-/.test(args.open) ? `open job ${args.open.replace(/^job /, "")}` : `open #${args.open}`);

	if (args.search !== undefined) parts.push(`search ${searchText(args.search)}`);

	if (args.context !== undefined) parts.push(`±${args.context} lines`);

	if (args.cursor !== undefined) parts.push("next page");

	if (args.export === true) parts.push("export");

	return parts.map((part) => ` · ${untrustedText(part)}`).join("");
}

export function renderStatusCall(args: StatusParams, theme: Theme) {
	const title = `▸ ${theme.fg("toolTitle", theme.bold("Status"))}`;

	if (args.who === undefined) return new Text(`${title}${theme.fg("dim", " · running children")}`, 0, 0);
	const who = untrustedText(args.who);

	return new Text(`${title} ${theme.fg("accent", theme.bold(who))}${theme.fg("dim", viewHint(args))}`, 0, 0);
}

function icon(state: DisplayState, theme: Theme) {
	switch (state) {
		case "running":
			return theme.fg("accent", "⏵");
		case "ok":
			return theme.fg("success", "✓");
		case "error":
			return theme.fg("error", "✗");
		default:
			return theme.fg("dim", "·");
	}
}

function hint(paint: Paint, hidden: number, noun: string) {
	const { theme } = paint;

	return `${theme.fg("muted", `... (${hidden} ${noun},`)} ${paint.keyHint("app.tools.expand", "to expand")}${theme.fg("muted", ")")}`;
}

interface Bound<T> {
	plainOf: (item: T) => string[];
	styleOf: (items: T[]) => string[];
	clip?: (item: T, rows: number, fromEnd: boolean, width: number) => T;
	keep?: "start" | "end";
	indent?: string;
}

function rowsOf(lines: string[], width: number) {
	return lines.flatMap((line) => wrapTextWithAnsi(line, width));
}

function bounded<T>(items: T[], bound: Bound<T>, paint: Paint) {
	const indent = bound.indent ?? "";
	const width = Math.max(1, paint.width - visibleWidth(indent));
	const wrap = (lines: string[]) => rowsOf(lines, width).map((row) => `${indent}${row}`);

	if (paint.expanded) return { rows: wrap(bound.styleOf(items)), hidden: 0 };
	const counts = items.map((item) => rowsOf(bound.plainOf(item), width).length);
	const total = counts.reduce((sum, count) => sum + count, 0);

	if (total <= PREVIEW_LINES) return { rows: wrap(bound.styleOf(items)), hidden: 0 };
	const fromEnd = bound.keep === "end";
	let taken = 0;
	let count = 0;

	while (taken < PREVIEW_LINES) {
		taken += counts[fromEnd ? items.length - 1 - count : count];
		count++;
	}

	const shown = fromEnd ? items.slice(items.length - count) : items.slice(0, count);
	const over = taken - PREVIEW_LINES;
	const edge = fromEnd ? 0 : shown.length - 1;

	if (over > 0 && bound.clip)
		shown[edge] = bound.clip(shown[edge], counts[fromEnd ? items.length - count : count - 1] - over, fromEnd, width);
	const rows = wrap(bound.styleOf(shown));

	return {
		rows: fromEnd ? rows.slice(-PREVIEW_LINES) : rows.slice(0, PREVIEW_LINES),
		hidden: total - PREVIEW_LINES,
	};
}

// WARNING: a row holds at most width chars plus its break space; a shorter clip changes the visible rows.
function clipLine(line: string, rows: number, fromEnd: boolean, width: number) {
	const chars = (rows + 1) * (width + 1);

	if (line.length <= chars) return line;

	if (!fromEnd) {
		const end = /[\ud800-\udbff]/.test(line[chars - 1]) ? chars - 1 : chars;

		return line.slice(0, end);
	}

	const start = line.length - chars;

	return line.slice(/[\udc00-\udfff]/.test(line[start]) ? start + 1 : start);
}

function preview<T>(items: T[], bound: Bound<T>, paint: Paint) {
	const { rows, hidden } = bounded(items, bound, paint);

	if (hidden === 0) return rows;

	return bound.keep === "end"
		? [hint(paint, hidden, "earlier lines"), ...rows]
		: [...rows, hint(paint, hidden, "more lines")];
}

function withCut(lines: string[], cutAt: number | undefined) {
	if (cutAt === undefined) return lines;
	const at = Math.min(cutAt, lines.length);

	return [...lines.slice(0, at), CUT_ROW, ...lines.slice(at)];
}

function plainRow(line: string) {
	return [line === CUT_ROW ? CUT_NOTE : line];
}

function styledPreview(lines: string[], paint: Paint, keep: "start" | "end" = "start", indent = "") {
	return preview(lines, { plainOf: (line) => [line], styleOf: (shown) => shown, keep, indent, clip: clipLine }, paint);
}

function plainCode(code: string) {
	return code.replace(/\r/g, "").replace(/\t/g, TAB).trimEnd().split("\n");
}

function codeLines(code: string, language: string | undefined, paint: Paint) {
	const text = plainCode(code).join("\n");

	return language === undefined
		? text.split("\n").map((line) => paint.theme.fg("toolOutput", line))
		: paint.highlight(text, language);
}

function styleCode(shown: string[], language: string | undefined, paint: Paint) {
	const rows: string[] = [];
	let group: string[] = [];

	const flush = () => {
		if (group.length > 0) rows.push(...codeLines(group.join("\n"), language, paint));
		group = [];
	};

	for (const line of shown) {
		if (line !== CUT_ROW) group.push(line);
		else {
			flush();
			rows.push(paint.theme.fg("muted", CUT_NOTE));
		}
	}

	flush();

	return rows;
}

function codePreview(
	code: string,
	language: string | undefined,
	paint: Paint,
	keep: "start" | "end" = "start",
	cutAt?: number,
) {
	return preview(
		withCut(plainCode(code), cutAt),
		{ plainOf: plainRow, styleOf: (shown) => styleCode(shown, language, paint), keep, clip: clipLine },
		paint,
	);
}

function textPreview(
	lines: string[],
	color: Parameters<Theme["fg"]>[0],
	paint: Paint,
	keep: "start" | "end" = "start",
	indent = "",
	cutAt?: number,
) {
	const plain = withCut(
		lines.map((line) => line.replace(/\t/g, TAB)),
		cutAt,
	);

	return preview(
		plain,
		{
			plainOf: plainRow,
			styleOf: (shown) =>
				shown.map((line) => (line === CUT_ROW ? paint.theme.fg("muted", CUT_NOTE) : paint.theme.fg(color, line))),
			keep,
			indent,
			clip: clipLine,
		},
		paint,
	);
}

function jobRows(jobs: DisplayJob[], paint: Paint) {
	const { theme } = paint;

	return jobs.flatMap((job) => {
		const command = job.call.code ?? "";
		const head = `${icon(job.state, theme)} ${theme.fg("toolTitle", `job ${job.id}`)}`;
		const room = Math.min(ROW_CALL_WIDTH, paint.width - visibleWidth(head) - visibleWidth(job.note) - 4);

		const inline =
			room < MIN_HEADER_CALL_WIDTH ? "" : (codeLines(oneLine(command, room), job.call.language, paint)[0] ?? "");

		const row = `${head}  ${inline === "" ? "" : `${inline}  `}${theme.fg("dim", job.note)}`;
		const lines = [row];

		if (paint.expanded && command.trimEnd().includes("\n")) {
			lines.push(...codeLines(command, job.call.language, paint).map((line) => `  ${line}`));
		}

		lines.push(...textPreview(job.output ?? [], "toolOutput", paint, "end", "  "));

		return lines;
	});
}

function callLanguage(call: DisplayCall) {
	return call.language ?? (call.path === undefined ? undefined : getLanguageFromPath(call.path));
}

function oneLine(text: string, width: number) {
	const first = (text.split("\n")[0] ?? "").replace(/\t/g, TAB);
	const more = first !== text.trimEnd().replace(/\t/g, TAB);
	const cut = truncateToWidth(first, width, "…");

	return more && cut === first ? `${first} …` : cut;
}

function plainInlineCall(call: DisplayCall, width: number) {
	if (call.code !== undefined && call.path === undefined) return oneLine(call.code, width);

	if (call.path !== undefined) return truncateToWidth(call.path, width, "…");

	return oneLine(call.text ?? "", width);
}

function inlineCall(call: DisplayCall, width: number, paint: Paint) {
	const { theme } = paint;
	const plain = plainInlineCall(call, width);

	if (call.code !== undefined && call.path === undefined) return codeLines(plain, callLanguage(call), paint)[0] ?? "";

	return call.path === undefined ? theme.fg("muted", plain) : theme.fg("accent", plain);
}

function pad(text: string, width: number) {
	return text + " ".repeat(Math.max(0, width - visibleWidth(text)));
}

function stepRows(steps: DisplayStep[], paint: Paint) {
	const { theme } = paint;
	const numberWidth = Math.max(...steps.map((step) => step.number.length + 2 * step.depth)) + 1;
	const toolWidth = Math.min(TOOL_NAME_WIDTH, Math.max(...steps.map((step) => step.call.tool.length)));
	const callWidth = Math.max(...steps.map((step) => visibleWidth(plainInlineCall(step.call, ROW_CALL_WIDTH))));
	const indent = " ".repeat(numberWidth + 1);

	const row = (step: DisplayStep, styled: boolean) => {
		const fg = styled
			? (color: Parameters<Theme["fg"]>[0], text: string) => theme.fg(color, text)
			: (_: string, text: string) => text;

		const number = pad(`${"  ".repeat(step.depth)}#${step.number}`, numberWidth);
		const tool = pad(fg("toolTitle", truncateToWidth(step.call.tool, toolWidth, "…")), toolWidth);
		const call = styled ? inlineCall(step.call, ROW_CALL_WIDTH, paint) : plainInlineCall(step.call, ROW_CALL_WIDTH);
		const note = step.note === "" ? "" : ` ${fg("dim", step.note)}`;
		const mark = styled ? icon(step.state, theme) : "·";
		const line = `${fg("dim", number)} ${tool}  ${pad(call, callWidth)}  ${mark}${note}`;

		return step.match === undefined ? [line] : [line, `${indent}${fg("toolOutput", step.match)}`];
	};

	return preview(
		steps,
		{ plainOf: (step) => row(step, false), styleOf: (shown) => shown.flatMap((step) => row(step, true)) },
		paint,
	);
}

function lineCount(count: number) {
	return `${count} line${count === 1 ? "" : "s"}`;
}

function mutedLines(lines: string[] | undefined, paint: Paint) {
	return (lines ?? []).map((line) => paint.theme.fg("muted", line));
}

function renderRoster(display: Extract<StatusDisplay, { kind: "roster" }>, paint: Paint) {
	const { theme } = paint;
	const notes = (display.notes ?? []).map((line) => theme.fg("warning", line));

	if (display.rows.length === 0) return [...notes, theme.fg("muted", `No ${display.label}.`)];

	const row = (member: DisplayRosterRow) => {
		const agent = member.agent ? theme.fg("dim", ` (${member.agent})`) : "";
		const path = member.path ? theme.fg("dim", ` ${member.path}`) : "";

		return `${icon(member.state, theme)} ${theme.fg("accent", member.name)}${agent}${path}  ${theme.fg("dim", member.text)}`;
	};

	const more = display.more > 0 ? [theme.fg("muted", `… ${display.more} more ${display.label}`)] : [];

	return [...notes, ...styledPreview([...display.rows.map(row), ...more], paint)];
}

function renderSummary(display: Extract<StatusDisplay, { kind: "summary" }>, paint: Paint, who: string | undefined) {
	const { theme } = paint;
	const lines: string[] = [];

	if (who !== undefined && who !== display.name) lines.push(theme.fg("accent", theme.bold(display.name)));
	lines.push(`${icon(display.state, theme)} ${display.headline}`);

	if (display.call) {
		const call = display.call;

		if (call.code !== undefined) lines.push(...codePreview(call.code, callLanguage(call), paint));
		else lines.push(inlineCall(call, INLINE_CALL_WIDTH, paint));
	}

	const output = display.output?.lines ?? [];

	if (output.length > 0 && paint.expanded) {
		lines.push(theme.fg("muted", "output so far:"), ...textPreview(output, "toolOutput", paint));
	} else if (output.length > 0) {
		lines.push(hint(paint, output.length, `${output.length === 1 ? "line" : "lines"} of output so far`));
	}

	if (display.jobs) lines.push(...jobRows(display.jobs, paint));

	lines.push(theme.fg("dim", display.facts));

	if (display.failure) lines.push(theme.fg("error", `last failure: ${display.failure}`));

	if (display.reply) lines.push(`${theme.fg("dim", "last reply:")} ${theme.fg("toolOutput", display.reply)}`);

	return lines;
}

function renderSteps(display: Extract<StatusDisplay, { kind: "steps" }>, paint: Paint) {
	const { theme } = paint;
	const head: string[] = [];

	if (display.search) {
		const count = display.steps.filter((step) => step.match !== undefined).length;
		head.push(theme.fg("muted", `${count} match${count === 1 ? "" : "es"}${display.more ? " so far" : ""}`));
	}

	if (display.steps.length === 0 && !display.search) head.push(theme.fg("muted", "no steps"));
	const tail = mutedLines([...(display.more ? [display.more] : []), ...display.notes], paint);

	return [...head, ...(display.steps.length > 0 ? stepRows(display.steps, paint) : []), ...tail];
}

function openOutput(display: Extract<StatusDisplay, { kind: "open" }>, paint: Paint) {
	const output = display.output;

	if (!output || output.lines.length === 0) return [];
	const language = output.path === undefined ? undefined : getLanguageFromPath(output.path);
	const keep = output.tail ? "end" : "start";

	if (language !== undefined) return ["", ...codePreview(output.lines.join("\n"), language, paint, keep, output.cutAt)];
	const color = display.step.state === "error" ? "error" : "toolOutput";

	return ["", ...textPreview(output.lines, color, paint, keep, "", output.cutAt)];
}

function renderOpen(display: Extract<StatusDisplay, { kind: "open" }>, paint: Paint) {
	const { theme } = paint;
	const { step, code } = display;
	const output = display.output;
	const size = output ? ` · ${lineCount(output.total ?? output.lines.length)}` : "";
	const note = step.note === "" ? "" : ` ${theme.fg("dim", step.note)}`;
	const status = `${icon(step.state, theme)}${note}${theme.fg("dim", size)}`;
	const codeText = code?.code ?? "";
	const room = Math.min(INLINE_CALL_WIDTH, paint.width - visibleWidth(step.call.tool) - visibleWidth(status) - 4);
	const path = step.call.path;

	const oneLiner =
		path === undefined &&
		display.codeCutAt === undefined &&
		!codeText.includes("\n") &&
		visibleWidth(codeText) <= INLINE_CALL_WIDTH;

	const inHeader = code === undefined || path !== undefined || oneLiner;
	const call = inHeader && room >= MIN_HEADER_CALL_WIDTH ? `  ${inlineCall(step.call, room, paint)}` : "";
	const lines = [`${theme.fg("toolTitle", theme.bold(step.call.tool))}${call}  ${status}`];

	if (path !== undefined && (call === "" || visibleWidth(path) > room)) lines.push(theme.fg("muted", `path: ${path}`));

	if (code && (!oneLiner || call === "" || visibleWidth(codeText) > room)) {
		lines.push(...codePreview(codeText, callLanguage(code), paint, "start", display.codeCutAt));
	}

	if (display.args) lines.push(...textPreview(display.args, "muted", paint));

	if (display.calls) lines.push(...stepRows(display.calls, paint));

	lines.push(...openOutput(display, paint));

	if (output?.more) lines.push(theme.fg("muted", output.more));

	return [...lines, ...mutedLines(display.notes, paint), ...mutedLines(display.more ? [display.more] : [], paint)];
}

function renderNote(display: Extract<StatusDisplay, { kind: "note" }>, paint: Paint) {
	const { theme } = paint;
	const lines = display.text.split("\n");

	if (display.tone !== "error") return textPreview(lines, display.tone, paint);
	const head = `${icon("error", theme)} ${theme.fg("error", lines[0])}`;
	const rest = lines.slice(1).map((line) => theme.fg("muted", line));

	if (paint.expanded) return styledPreview([head, ...rest], paint);
	const shown = bounded([head], { plainOf: (line) => [line], styleOf: (items) => items }, paint);
	const hidden = shown.hidden + rowsOf(rest, paint.width).length;

	return hidden === 0 ? shown.rows : [...shown.rows, hint(paint, hidden, "more lines")];
}

function fallbackLines(result: AgentToolResult<StatusDetails | undefined>, paint: Paint) {
	const text = result.content.map((block) => (block.type === "text" ? block.text : "")).join("");
	const lines = untrustedText(text).split("\n");
	const body = lines[0]?.startsWith("Observation data from") ? lines.slice(1) : lines;

	return textPreview(body, "dim", paint);
}

interface ViewKey {
	content: AgentToolResult<StatusDetails | undefined>["content"];
	details: StatusDetails | undefined;
	expanded: boolean;
	theme: Theme;
}

const views = new WeakMap<Component, ViewKey>();

function sameView(component: Component | undefined, key: ViewKey) {
	const seen = component === undefined ? undefined : views.get(component);

	return (
		seen !== undefined &&
		seen.content === key.content &&
		seen.details === key.details &&
		seen.expanded === key.expanded &&
		seen.theme === key.theme
	);
}

export function renderStatusResult(
	result: AgentToolResult<StatusDetails | undefined>,
	options: Pick<ToolRenderResultOptions, "expanded">,
	theme: Theme,
	context: RenderContext,
	highlight: Highlight = highlightCode,
) {
	const key: ViewKey = { content: result.content, details: result.details, expanded: options.expanded, theme };

	if (context.lastComponent !== undefined && sameView(context.lastComponent, key)) return context.lastComponent;
	let cached: { width: number; lines: readonly string[] } | undefined;

	const component = {
		render(width: number) {
			if (cached?.width !== width) {
				const paint: Paint = {
					theme,
					highlight,
					expanded: options.expanded,
					keyHint: context.keyHint,
					width: Math.max(1, width - 2 * PADDING_X),
				};

				cached = { width, lines: new Text(statusLines(result, paint, context).join("\n"), PADDING_X, 0).render(width) };
			}

			return cached.lines;
		},
		invalidate() {
			cached = undefined;
		},
	} satisfies Component;

	views.set(component, key);

	return component;
}

function statusLines(result: AgentToolResult<StatusDetails | undefined>, paint: Paint, context: RenderContext) {
	const raw = result.details?.display;
	const display = raw === undefined ? undefined : safeDisplay(raw);
	const who = context.args?.who === undefined ? undefined : untrustedText(context.args.who);

	switch (display?.kind) {
		case "roster":
			return renderRoster(display, paint);
		case "summary":
			return renderSummary(display, paint, who);
		case "steps":
			return renderSteps(display, paint);
		case "open":
			return renderOpen(display, paint);
		case "note":
			return renderNote(display, paint);
		default:
			return fallbackLines(result, paint);
	}
}
