import { Editor, type EditorTheme, type TUI, visibleWidth } from "@earendil-works/pi-tui";
import { fitLine } from "../overlay/render-helpers.ts";
import type { Theme } from "@earendil-works/pi-coding-agent";
import type { JobRoute } from "./job-message-route.ts";
import { inlinePlain, multilinePlain } from "./jobs-plain-text.ts";
import { cut, jobIcon, jobName } from "./jobs-render.ts";
import type { ListedJob } from "./jobs-tree.ts";

const STOP_PLACEHOLDER = "note for the agent";

const MESSAGE_PLACEHOLDER = "what's wrong with this job?";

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
export function stopSheetLines(job: ListedJob, editor: Editor, wake: boolean, width: number, theme: Theme) {
	const title = ` ${theme.fg("warning", "Stop ")}${theme.bold(theme.fg("text", cut(jobName(job), width - 8)))}`;

	if (job.plainStop) return ["", title].map((line) => fitLine(line, width));

	return [
		"",
		title,
		...editorRows(editor, STOP_PLACEHOLDER, width, theme),
		` ${segmented(["Wake the agent", "Don't wake"], wake ? 0 : 1, theme)}`,
	].map((line) => fitLine(line, width));
}

export function messageSheetLines(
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
