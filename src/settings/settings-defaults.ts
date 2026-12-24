import { type ExtensionAPI, type ExtensionContext, getAgentDir } from "@earendil-works/pi-coding-agent";
import { isSubagentChildEnvironment } from "../launch/child-environment.ts";
import { withKeyDefaults } from "../keybindings/extension-keybindings.ts";
import { withPanelDefaults } from "../panel/panel-collapse.ts";
import { readSubagentsSettings, writeSubagentsSettings } from "./subagents-settings-file.ts";

// WARNING: README (UI, keybindings): fills in what pi-subagents.json leaves out, so the file shows every setting the operator can change; one read and one write for all of them, without a notice. A file that cannot be read or written, and a keybindings or panels value that is not an object, keep what the operator wrote.
function addMissingDefaults(agentDir: string) {
	const read = readSubagentsSettings(agentDir);

	if (!read.ok) return;

	const additions = [withKeyDefaults(read.data), withPanelDefaults(read.data)].filter(
		(addition) => addition !== undefined,
	);

	if (additions.length === 0) return;

	writeSubagentsSettings(read, {
		...read.data,
		...Object.fromEntries(additions.map((addition) => [addition.key, addition.value])),
	});
}

// WARNING: only a top-level TUI session writes the operator's file: a child, a print, JSON or RPC run and a session without a UI leave it alone. Installed apart from the panels, so a gated Jobs panel still gets its default.
export function installSettingsDefaults(pi: ExtensionAPI, agentDir = getAgentDir()) {
	pi.on("session_start", (_event, ctx: ExtensionContext) => {
		if (!ctx.hasUI || ctx.mode !== "tui" || isSubagentChildEnvironment()) return;
		addMissingDefaults(agentDir);
	});
}
