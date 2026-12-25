import { type ExtensionAPI, type ExtensionContext, getAgentDir } from "@earendil-works/pi-coding-agent";
import { isSubagentChildEnvironment } from "../launch-contract/child-launch-env.ts";
import { isJsonObject, type JsonObject, type JsonValue } from "../session/session-json.ts";
import { readSubagentsSettings, writeSubagentsSettings } from "./subagents-settings-file.ts";

export interface SettingDefaults {
	readonly key: string;
	readonly entries: Readonly<Record<string, JsonValue>>;
}

function withMissingEntries(value: JsonValue | undefined, entries: SettingDefaults["entries"]) {
	const written = value === undefined ? {} : value;

	if (!isJsonObject(written)) return undefined;
	const missing = Object.entries(entries).filter(([name]) => !Object.hasOwn(written, name));

	return missing.length === 0 ? undefined : { ...written, ...Object.fromEntries(missing) };
}

// WARNING: README (UI, keybindings): fills in what pi-subagents.json leaves out, so the file shows every setting the operator can change; one read and one write for all of them, without a notice. A file that cannot be read or written, and a keybindings or panels value that is not an object, keep what the operator wrote.
function addMissingDefaults(agentDir: string, defaults: readonly SettingDefaults[]) {
	const read = readSubagentsSettings(agentDir);

	if (!read.ok) return;

	const changes: JsonObject = {};

	for (const { key, entries } of defaults) {
		const filled = withMissingEntries(read.data[key], entries);

		if (filled) changes[key] = filled;
	}

	if (Object.keys(changes).length > 0) writeSubagentsSettings(read, changes);
}

// WARNING: only a top-level TUI session writes the operator's file: a child, a print, JSON or RPC run and a session without a UI leave it alone. Installed apart from the panels, so a gated Jobs panel still gets its default.
export function installSettingsDefaults(pi: ExtensionAPI, defaults: readonly SettingDefaults[]) {
	const agentDir = getAgentDir();

	pi.on("session_start", (_event, ctx: ExtensionContext) => {
		if (!ctx.hasUI || ctx.mode !== "tui" || isSubagentChildEnvironment()) return;
		addMissingDefaults(agentDir, defaults);
	});
}
