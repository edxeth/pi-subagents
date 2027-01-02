import type { Theme as PiTheme } from "@earendil-works/pi-coding-agent";
import { Editor, type EditorTheme, type TUI } from "@earendil-works/pi-tui";
import { fitLine } from "../text/overlay-rows.ts";
import { multilinePlain } from "../text/plain-text.ts";

type Theme = Pick<PiTheme, "fg">;

export function noteEditor(tui: TUI, theme: Theme) {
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
export function feedNoteEditor(editor: Editor, data: string) {
	editor.handleInput(data);
	const shown = editor.getText();

	if (multilinePlain(shown) !== shown) editor.setText(multilinePlain(editor.getExpandedText()));
}

export function noteEditorRows(editor: Editor, placeholder: string, width: number, theme: Theme) {
	const rows = editor.render(width);

	if (editor.getText() === "" && rows[1] !== undefined)
		rows[1] = fitLine(`${rows[1].trimEnd()}${theme.fg("dim", placeholder)}`, width);

	return rows;
}
