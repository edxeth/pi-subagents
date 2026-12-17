import { type ExtensionAPI, type ExtensionContext, getAgentDir } from "@earendil-works/pi-coding-agent";
import { isSubagentChildEnvironment } from "./child-environment.ts";
import { withKeyDefaults } from "./extension-keybindings.ts";
import { withPanelDefaults } from "./panel-collapse.ts";
import { readSubagentsSettings, writeSubagentsSettings } from "./subagents-settings-file.ts";

// WARNING: README (UI, keybindings): fills in what pi-subagents.json leaves out, so the file shows every setting the operator can change; one read, one write and one notice for all of them. A file that cannot be read, and a keybindings or panels value that is not an object, keep what the operator wrote.
function addMissingDefaults(agentDir: string) {
	const read = readSubagentsSettings(agentDir);

	if (!read.ok) return undefined;

	const additions = [withKeyDefaults(read.data), withPanelDefaults(read.data)].filter(
		(addition) => addition !== undefined,
	);

	if (additions.length === 0) return undefined;
	const data = { ...read.data, ...Object.fromEntries(additions.map((addition) => [addition.key, addition.value])) };

	return { added: additions.flatMap((addition) => addition.added), write: writeSubagentsSettings(read, data) };
}

// WARNING: only a top-level TUI session writes the operator's file: a child, a print, JSON or RPC run and a session without a UI leave it alone. Installed apart from the panels, so a gated Jobs panel still gets its default.
export function installSettingsDefaults(pi: ExtensionAPI, agentDir = getAgentDir()) {
	pi.on("session_start", (_event, ctx: ExtensionContext) => {
		if (!ctx.hasUI || ctx.mode !== "tui" || isSubagentChildEnvironment()) return;
		const result = addMissingDefaults(agentDir);

		if (!result) return;

		// WARNING: README (UI): a file pi-subagents cannot write (read-only, a dangling link) is the operator's choice; the defaults are not added and nothing is said.
		if (!result.write.ok) return;

		ctx.ui.notify(
			`[pi-subagents] Added the defaults of ${result.added.join(", ")} to ${result.write.path}; change them there (README: UI, Keybindings).`,
			"info",
		);
	});
}
