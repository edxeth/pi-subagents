import {
	Editor,
	type EditorTheme,
	Key,
	matchesKey,
	type TUI,
	visibleWidth,
	wrapTextWithAnsi,
} from "@earendil-works/pi-tui";
import { editorTakesKey } from "../../keybindings/editor-key-use.ts";
import { fitLine } from "../../manager/render-helpers.ts";
import type { Theme } from "@earendil-works/pi-coding-agent";
import { type JobRoute, jobRoute } from "./job-message-route.ts";
import { inlinePlain, multilinePlain } from "../../text/jobs-plain-text.ts";
import { cut, jobIcon, jobName } from "./jobs-render.ts";
import { jobKey, type KeyHint, type ListedJob, moveRoute, type MoveRoute } from "./jobs-tree.ts";

// WARNING: a sheet belongs to the job it opened on, never to the selection; its editor holds its own draft.
export type Sheet =
	| { kind: "stop"; serial: number; job: ListedJob; editor: Editor; wake: boolean }
	| { kind: "message"; serial: number; job: ListedJob; editor: Editor; gone: boolean; sending: boolean }
	| {
			kind: "move";
			serial: number;
			job: ListedJob;
			editor: Editor;
			sending: boolean;
			// WARNING: review F12: the size at which a render drew this sheet's whole limit; any input or resize since leaves Enter without it.
			limitDrawnAt?: string;
	  };

// WARNING: follows the sheet's job into the fresh list; returns why the sheet closes, or undefined while it stays.
export function refreshSheet(sheet: Sheet, jobs: readonly ListedJob[]) {
	const now = jobs.find((job) => jobKey(job) === jobKey(sheet.job));

	if (sheet.kind === "move") {
		// WARNING: a call that ends while its move is on the way keeps the sheet: the receipt says what happened.
		if (now !== undefined) sheet.job = now;
		else if (!sheet.sending) return "already ended";
	} else if (sheet.kind === "stop") {
		if (now?.state !== "running") return "already ended";

		if (now.stopping) return "already stopping";
		sheet.job = now;
	} else if (now === undefined) sheet.gone = true;
	else {
		sheet.job = now;
		sheet.gone = false;
	}

	return undefined;
}

export function sheetHints(sheet: Sheet) {
	const cancel = { key: "Esc", action: "cancel" };

	if (sheet.kind === "stop") {
		const toggle = sheet.job.plainStop ? [] : [{ key: "Tab", action: "toggle" }];

		return [{ key: "Enter", action: "stop" }, ...toggle, cancel] satisfies KeyHint[];
	}

	if (sheet.kind === "move") {
		return [
			sheet.sending ? { key: "", action: "moving…" } : { key: "Enter", action: "move" },
			cancel,
		] satisfies KeyHint[];
	}

	return [...(sheet.gone ? [] : [{ key: "Enter", action: "send" }]), cancel] satisfies KeyHint[];
}

const STOP_PLACEHOLDER = "note for the agent";

const MESSAGE_PLACEHOLDER = "what's wrong with this job?";

const MOVE_PLACEHOLDER = "note for the agent (optional)";

// WARNING: the user's decision after the review: a move in a subagent names the limit before Enter; the overlay cannot stop a subagent's job.
function moveLimit(route: Exclude<MoveRoute, { kind: "none" }>) {
	if (route.kind === "own") return "It keeps running as a job of this session, and k stops it there.";
	const name = inlinePlain(route.name);

	return `It keeps running as a job of ${name}, which gets its exit message. It cannot be stopped from here, and without exec_command ${name} cannot stop it either: it ends by itself, at its own timeout, or with ${name}.`;
}

// WARNING: the editor's cursor line and its lower border: the least of the editor a move sheet keeps beside its limit.
const EDITOR_TAIL_ROWS = 2;

function moveSheetParts(
	job: ListedJob,
	route: Exclude<MoveRoute, { kind: "none" }>,
	editor: Editor,
	width: number,
	theme: Theme,
) {
	const head = ` ${theme.fg("warning", "Move to the background ")}`;
	const title = `${head}${theme.bold(theme.fg("text", cut(jobName(job), width - visibleWidth(head) - 1)))}`;
	const limit = wrapTextWithAnsi(moveLimit(route), Math.max(1, width - 2)).map((row) => ` ${theme.fg("dim", row)}`);
	const fit = (lines: string[]) => lines.map((line) => fitLine(line, width));

	return {
		head: fit(["", title]),
		limit: fit(limit),
		editor: fit(editorRows(editor, MOVE_PLACEHOLDER, width, theme)),
	};
}

// WARNING: review F12: the limit is the operator's decision at Enter; a short terminal or a long draft gives up the head, then the editor's upper rows, never the limit. When even that does not fit, the sheet says so through `disclosed` and Enter moves nothing.
function fittedMoveSheet(parts: ReturnType<typeof moveSheetParts>, cap: number) {
	const { head, limit, editor } = parts;
	const all = [...head, ...limit, ...editor];

	if (all.length <= cap) return { lines: all, disclosed: true };
	const editorRoom = cap - limit.length;

	if (editorRoom < Math.min(EDITOR_TAIL_ROWS, editor.length)) return { lines: all.slice(-cap), disclosed: false };

	if (editorRoom >= editor.length) return { lines: all.slice(-cap), disclosed: true };

	return { lines: [...limit, ...editor.slice(-editorRoom)], disclosed: true };
}

export function fittedSheet(sheet: Sheet, width: number, theme: Theme, cap: number) {
	const route = sheet.kind === "move" ? moveRoute(sheet.job) : undefined;

	if (sheet.kind !== "move" || route === undefined || route.kind === "none") {
		return { lines: sheetLines(sheet, width, theme).slice(-cap), disclosed: true };
	}

	return fittedMoveSheet(moveSheetParts(sheet.job, route, sheet.editor, width, theme), cap);
}

export function sheetEditor(tui: TUI, theme: Theme) {
	const editorTheme = {
		borderColor: (text) => theme.fg("borderMuted", text),
		selectList: {
			description: (text) => theme.fg("muted", text),
			noMatch: (text) => theme.fg("warning", text),
			scrollInfo: (text) => theme.fg("dim", text),
			selectedPrefix: (text) => theme.fg("accent", text),
			selectedText: (text) => theme.fg("accent", text),
		},
	} satisfies EditorTheme;

	const editor = new Editor(tui, editorTheme, { paddingX: 1 });

	editor.focused = true;

	return editor;
}

// WARNING: the plain-text boundary runs before the editor paints: a key or a paste that leaves a character the boundary would escape is replaced by its escaped form at once.
// WARNING: README (keybindings): a sheet's editor takes only the keys it uses (undefined for any other), so a configured jobs.list.toggle key it leaves alone still closes the overlay.
export function sheetKeyAction(sheet: Sheet, data: string) {
	if (matchesKey(data, Key.escape)) return "cancel";

	if (sheet.kind === "stop" && matchesKey(data, Key.tab) && !sheet.job.plainStop) return "wake";

	if (matchesKey(data, Key.enter)) return "submit";
	const editable = sheet.kind === "stop" ? !sheet.job.plainStop : !sheet.sending;

	return editable && editorTakesKey(data) ? "edit" : undefined;
}

export function feedEditor(editor: Editor, data: string) {
	editor.handleInput(data);
	const shown = editor.getText();

	if (multilinePlain(shown) !== shown) editor.setText(multilinePlain(editor.getExpandedText()));
}

function editorRows(editor: Editor, placeholder: string, width: number, theme: Theme) {
	const rows = editor.render(width);

	if (editor.getText() === "" && rows[1] !== undefined)
		rows[1] = fitLine(`${rows[1].trimEnd()}${theme.fg("dim", placeholder)}`, width);

	return rows;
}

function segmented(options: readonly string[], active: number, theme: Theme) {
	return options
		.map((option, index) =>
			index === active ? theme.bg("selectedBg", theme.fg("text", ` ${option} `)) : theme.fg("muted", ` ${option} `),
		)
		.join(" ");
}

// WARNING: a job from a build before the operator's stop (`plainStop`) is stopped as a plain stop: no note and no wake choice it cannot honor.
function stopSheetLines(job: ListedJob, editor: Editor, wake: boolean, width: number, theme: Theme) {
	const title = ` ${theme.fg("warning", "Stop ")}${theme.bold(theme.fg("text", cut(jobName(job), width - 8)))}`;

	if (job.plainStop) return ["", title].map((line) => fitLine(line, width));

	return [
		"",
		title,
		...editorRows(editor, STOP_PLACEHOLDER, width, theme),
		` ${segmented(["Wake the agent", "Don't wake"], wake ? 0 : 1, theme)}`,
	].map((line) => fitLine(line, width));
}

function sheetLines(sheet: Sheet, width: number, theme: Theme) {
	if (sheet.kind === "stop") return stopSheetLines(sheet.job, sheet.editor, sheet.wake, width, theme);

	if (sheet.kind === "message") {
		return messageSheetLines(sheet.job, jobRoute(sheet.job), sheet.editor, sheet.gone, width, theme);
	}

	const route = moveRoute(sheet.job);

	if (route.kind === "none") return [];
	const parts = moveSheetParts(sheet.job, route, sheet.editor, width, theme);

	return [...parts.head, ...parts.limit, ...parts.editor];
}

function messageSheetLines(
	job: ListedJob,
	route: JobRoute,
	editor: Editor,
	gone: boolean,
	width: number,
	theme: Theme,
) {
	const relay = route.kind === "relay" ? theme.fg("dim", ` → ${route.member.name}`) : "";
	const left = gone ? theme.fg("warning", " · gone") : "";
	const id = ` · ${inlinePlain(job.id)}`;
	const about = `${cut(jobName(job), Math.max(1, width - 6 - (gone ? 7 : 0) - visibleWidth(id)))}${id}`;

	return [
		"",
		` ${theme.fg("accent", "Message ")}${theme.bold(theme.fg("text", route.label))}${relay}`,
		`   ${jobIcon(job, theme)} ${theme.fg("muted", about)}${left}`,
		...editorRows(editor, MESSAGE_PLACEHOLDER, width, theme),
		` ${theme.fg("dim", "+ job facts and its newest log lines")}`,
	].map((line) => fitLine(line, width));
}
