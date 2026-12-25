import { type ExtensionAPI, highlightCode, type Theme } from "@earendil-works/pi-coding-agent";
import { visibleWidth } from "@earendil-works/pi-tui";
import { formatElapsed } from "../../text/elapsed-format.ts";
import { type ExitDisplay, type ExitFacts, logIsUnknown, readExitDetails } from "./background-command-display.ts";
import {
	codeBlock,
	contentText,
	fallbackRows,
	logPathLines,
	logRows,
	noteRows,
	tailLines,
	warningRows,
} from "./job-box-rows.ts";
import {
	blockRows,
	expandHintText,
	fitRow,
	hidingOf,
	needsExpandHint,
	titleRows,
	wrapRows,
} from "./background-preview.ts";
import { EXIT_MESSAGE_TYPE } from "./exit-message-type.ts";
import { createSubagentMessageBox } from "../../messaging/tool/message-box.ts";
import type { DisplayState } from "../../observe/subagent-status-display.ts";
import { codeLines, type Highlight, icon, oneLine, type Paint } from "../../observe/subagent-status-paint.ts";
import { shownTitle } from "../../text/job-title.ts";
import { inlineText, untrustedText } from "../../observe/subagent-status-safe-display.ts";

const OUTCOME_WITHOUT_DISPLAY = new Map([
	["exited", "ended by a signal"],
	["stopped", "stopped"],
	["timed-out", "timed out"],
	["failed", "failed"],
]);

function exited(display: ExitDisplay | undefined, code: number) {
	const after = display === undefined ? "" : ` after ${formatElapsed(display.elapsedSeconds)}`;

	return `exited ${code}${after}`;
}

function outcomeOf({ state, exitCode, display }: ExitFacts) {
	if (display?.cleanup === true) return display.outcome;

	if (state === undefined) return "ended";

	if (state === "exited" && exitCode !== null && exitCode !== undefined) return exited(display, exitCode);
	const bare = OUTCOME_WITHOUT_DISPLAY.get(state);

	return bare === undefined ? state : (display?.outcome ?? bare);
}

function stateOf(facts: ExitFacts) {
	if (facts.state === undefined) return "none" satisfies DisplayState;

	// WARNING: an operator's cleanup box takes its icon from the cleanup, not from the job's own exit: only a signal sent reads as a stop.
	if (facts.display?.cleanup === true && facts.state !== "stopped") return "none" satisfies DisplayState;

	return (facts.state === "exited" && facts.exitCode === 0 ? "ok" : "error") satisfies DisplayState;
}

// WARNING: README (exec_command) gives the shape: one row when it fits whole, else the title on its own rows and "(id) — outcome" under it; nothing is cut.
function titledHeader(title: string, facts: ExitFacts, state: DisplayState, paint: Paint, hintText: string) {
	const { theme, width } = paint;
	const mark = icon(state, theme);
	const lead = visibleWidth(mark) + 1;
	const id = facts.id === undefined ? "" : `(${inlineText(facts.id)})`;
	const outcome = `${theme.fg("dim", "—")} ${inlineText(outcomeOf(facts))}`;
	const named = `${mark} ${theme.fg("toolTitle", theme.bold(title))}`;
	const row = `${named}${id === "" ? "" : ` ${theme.fg("dim", id)}`} ${outcome}`;

	if (visibleWidth(row) <= width) return titleRows(row, hintText, theme, width);
	const pad = " ".repeat(Math.min(lead, Math.max(0, width - 1)));
	const room = Math.max(1, width - pad.length);

	const top = wrapRows(title, room).map((part, index) =>
		fitRow(`${index === 0 ? `${mark} ` : pad}${theme.fg("toolTitle", theme.bold(part))}`, width),
	);

	const below = wrapRows(`${id === "" ? "" : `${theme.fg("dim", id)} `}${outcome}`, room).map(
		(part) => `${pad}${part}`,
	);

	const last = top.at(-1) ?? "";

	if (hintText === "") return [...top, ...below];

	if (visibleWidth(last) + visibleWidth(hintText) <= width) {
		return [...top.slice(0, -1), `${last}${theme.fg("dim", hintText)}`, ...below];
	}

	return [...top, ...below, fitRow(theme.fg("dim", hintText.trimStart()), width)];
}

function header(facts: ExitFacts, state: DisplayState, paint: Paint, width: number, hintText: string) {
	const { theme } = paint;
	const title = facts.display?.title === undefined ? "" : shownTitle(facts.display.title);

	if (title !== "") return titledHeader(title, facts, state, paint, hintText);
	const name = facts.id === undefined ? "background job" : `job ${inlineText(facts.id)}`;
	const row = `${icon(state, theme)} ${theme.fg("toolTitle", theme.bold(name))} ${theme.fg("dim", "—")} ${inlineText(outcomeOf(facts))}`;

	return paint.expanded ? wrapRows(row, width) : titleRows(row, hintText, theme, width);
}

function commandRows(command: string, paint: Paint, width: number) {
	const safe = untrustedText(command);

	if (paint.expanded) return blockRows(codeBlock(safe, paint), paint, width);

	return [fitRow(codeLines(oneLine(safe, width), "bash", paint)[0] ?? "", width)];
}

function exitLines(facts: ExitFacts, state: DisplayState, content: string, paint: Paint, hintText: string) {
	const { width } = paint;
	const view = facts.display;
	const head = header(facts, state, paint, width, hintText);

	if (view === undefined) return [...head, ...fallbackRows(content, paint, width)];

	if (view.cleanup === true)
		return [...head, ...warningRows(view.warnings, paint, width), ...noteRows(view.notes, paint, width)];
	const more = view.logMore ?? false;

	const lines = tailLines(content, view.logLines);
	const empty = facts.state === "failed" || logIsUnknown(view.warnings) ? undefined : "no output";
	const log = logRows({ lines, more, empty }, paint, width);

	return [
		...head,
		...commandRows(view.command, paint, width),
		...warningRows(view.warnings, paint, width),
		...noteRows(view.notes, paint, width),
		...(log.length === 0 ? [] : ["", ...log]),
		...(facts.logPath === undefined ? [] : logPathLines(facts.logPath, more && lines.length > 0, paint, width)),
	];
}

function background(state: DisplayState, theme: Theme) {
	if (state === "ok") return (line: string) => theme.bg("toolSuccessBg", line);

	return state === "error"
		? (line: string) => theme.bg("toolErrorBg", line)
		: (line: string) => theme.bg("toolPendingBg", line);
}

export function registerBackgroundExitRenderer(pi: ExtensionAPI, highlight: Highlight = highlightCode) {
	pi.registerMessageRenderer(EXIT_MESSAGE_TYPE, (message, options, theme) => {
		const facts = readExitDetails(message);
		const state = stateOf(facts);
		const content = contentText(message.content);

		return createSubagentMessageBox(
			options,
			(width) => {
				const keyHint: Paint["keyHint"] = (binding, words) => options.keyHint(binding, words);

				const draw = (expanded: boolean, hints: Paint["keyHint"], hintText: string) =>
					exitLines(facts, state, content, { theme, highlight, expanded, keyHint: hints, width }, hintText);

				if (options.expanded) return draw(true, keyHint, "").join("\n");
				const hiding = hidingOf((expanded, hints) => draw(expanded, hints, ""), keyHint);
				const hintText = needsExpandHint(hiding) ? expandHintText((binding) => options.keyText(binding)) : "";

				return draw(false, keyHint, hintText).join("\n");
			},
			background(state, theme),
		);
	});
}
