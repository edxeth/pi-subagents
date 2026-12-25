import { agentTag } from "../agents/agent-tag.ts";
import {
	type AgentToolResult,
	getLanguageFromPath,
	highlightCode,
	type KeybindingHints,
	type Theme,
	type ToolRenderResultOptions,
} from "@earendil-works/pi-coding-agent";
import { type Component, Text, truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";
import {
	type DisplayRosterRow,
	type DisplayStep,
	OBSERVATION_HEADER,
	type StatusDetails,
	type StatusDisplay,
} from "./subagent-status-display.ts";
import {
	ROW_CALL_WIDTH,
	INLINE_CALL_WIDTH,
	MIN_HEADER_CALL_WIDTH,
	type Highlight,
	type Paint,
	icon,
	hint,
	rowsOf,
	bounded,
	preview,
	styledPreview,
	codePreview,
	textPreview,
	callLanguage,
	plainInlineCall,
	inlineCall,
} from "../text/preview-rows.ts";
import { renderSummary } from "./subagent-status-render-summary.ts";
import { IGNORE_CASE_PREFIX } from "../text/search-pattern.ts";
import { namedJob, type StatusParams } from "./subagent-status-request.ts";
import { safeDisplay } from "./subagent-status-safe-display.ts";
import { untrustedText } from "../text/plain-text.ts";

const TOOL_NAME_WIDTH = 10;

const PADDING_X = 2;

type RenderContext = Pick<KeybindingHints, "keyHint"> & { args?: StatusParams; lastComponent?: Component | undefined };

function searchText(search: string) {
	return search.startsWith(IGNORE_CASE_PREFIX) ? `/${search.slice(IGNORE_CASE_PREFIX.length)}/i` : `/${search}/`;
}

function viewHint(args: StatusParams) {
	const parts: string[] = [];

	if (args.steps !== undefined) parts.push(`steps ${args.steps}`);

	if (args.open !== undefined) {
		const job = namedJob(args.open);
		parts.push(job === undefined ? `open #${args.open}` : `open job ${job}`);
	}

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
		const agent = member.agent ? theme.fg("dim", ` ${agentTag(member.agent)}`) : "";
		const path = member.path ? theme.fg("dim", ` ${member.path}`) : "";

		return `${icon(member.state, theme)} ${theme.fg("accent", member.name)}${agent}${path}  ${theme.fg("dim", member.text)}`;
	};

	const more = display.more > 0 ? [theme.fg("muted", `… ${display.more} more ${display.label}`)] : [];

	return [...notes, ...styledPreview([...display.rows.map(row), ...more], paint)];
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

	const titled = display.title !== undefined && display.title !== "";
	const inHeader = !titled && (code === undefined || path !== undefined || oneLiner);
	const call = inHeader && room >= MIN_HEADER_CALL_WIDTH ? `  ${inlineCall(step.call, room, paint)}` : "";

	const name = titled
		? theme.fg("toolTitle", theme.bold(display.title ?? ""))
		: theme.fg("toolTitle", theme.bold(step.call.tool));

	const lines = [`${name}${call}  ${status}`];

	if (path !== undefined && (call === "" || visibleWidth(path) > room)) lines.push(theme.fg("muted", `path: ${path}`));

	if (code && (titled || !oneLiner || call === "" || visibleWidth(codeText) > room)) {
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
	const body = lines[0]?.startsWith(OBSERVATION_HEADER) ? lines.slice(1) : lines;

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
