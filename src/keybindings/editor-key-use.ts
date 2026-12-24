import {
	decodePrintableKey,
	getKeybindings,
	type Keybinding,
	matchesKey,
	TUI_KEYBINDINGS,
} from "@earendil-works/pi-tui";

const EDITOR_ACTIONS = Object.keys(TUI_KEYBINDINGS).filter(
	(id): id is Keybinding =>
		id in TUI_KEYBINDINGS && (id.startsWith("tui.editor.") || id.startsWith("tui.input.")) && id !== "tui.input.copy",
);

// WARNING: mirrors Editor.handleInput in pi-tui's components/editor.js (1.10.0): a paste, an editor or input action under the active keybindings, its raw new-line forms and printable text; Ctrl+C (tui.input.copy) it leaves to its host.
export function editorTakesKey(data: string) {
	if (data.includes("\u001b[200~")) return true;
	const keybindings = getKeybindings();

	if (keybindings.matches(data, "tui.input.copy")) return false;

	if (EDITOR_ACTIONS.some((id) => keybindings.matches(data, id))) return true;

	if (data === "\n" || data === "\u001b\r" || data === "\u001b[13;2~" || matchesKey(data, "shift+space")) return true;

	if (
		(data.length > 1 && data.includes("\u001b") && data.includes("\r")) ||
		(data.charCodeAt(0) === 10 && data.length > 1)
	) {
		return true;
	}

	return decodePrintableKey(data) !== undefined || data.charCodeAt(0) >= 32;
}
