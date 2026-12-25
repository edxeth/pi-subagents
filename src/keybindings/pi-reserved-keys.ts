import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
	type JsonObject,
	type JsonValue,
	parseJson,
	readJsonObject,
	readJsonString,
	readJsonStringArray,
} from "../session/session-json.ts";
import { canonicalKey, isSchemaKey, sharesInput } from "./key-ids.ts";

export interface ReservedKey {
	action: string;
	key: string;
	windows?: boolean;
}

// WARNING: mirrors RESERVED_KEYBINDINGS_FOR_EXTENSION_CONFLICTS in Pi's dist/core/extensions/runner.js (1.10.0) and the default keys of those actions in dist/core/keybindings.js and pi-tui's keybindings.js; Pi exports neither from its package root. "windows" is Pi's useWindowsKeybindings: win32, or Linux under WSL.
const RESERVED_DEFAULTS = {
	"app.interrupt": ["escape"],
	"app.clear": ["ctrl+c"],
	"app.exit": ["ctrl+d"],
	"app.suspend": process.platform === "win32" ? [] : ["ctrl+z"],
	"app.thinking.cycle": ["shift+tab"],
	"app.model.cycleForward": ["ctrl+p"],
	"app.model.cycleBackward": { windows: ["alt+p"], other: ["shift+ctrl+p"] },
	"app.model.select": ["ctrl+l"],
	"app.tools.expand": ["ctrl+o"],
	"app.thinking.toggle": ["ctrl+t"],
	"app.editor.external": ["ctrl+g"],
	"app.message.copy": ["ctrl+x"],
	"app.message.followUp": { windows: ["ctrl+q"], other: ["alt+enter"] },
	"tui.input.submit": ["enter"],
	"tui.select.confirm": ["enter"],
	"tui.select.cancel": ["escape", "ctrl+c"],
	"tui.input.copy": ["ctrl+c"],
	"tui.editor.deleteToLineEnd": ["ctrl+k"],
} satisfies Record<string, readonly string[] | { windows: readonly string[]; other: readonly string[] }>;

// WARNING: KEYBINDING_NAME_MIGRATIONS in Pi's keybindings.js, for the reserved actions only: Pi still reads these old names from keybindings.json, and the new name wins when both are there.
const LEGACY_NAMES: ReadonlyMap<string, string> = new Map(
	Object.entries({
		interrupt: "app.interrupt",
		clear: "app.clear",
		exit: "app.exit",
		suspend: "app.suspend",
		cycleThinkingLevel: "app.thinking.cycle",
		cycleModelForward: "app.model.cycleForward",
		cycleModelBackward: "app.model.cycleBackward",
		selectModel: "app.model.select",
		expandTools: "app.tools.expand",
		toggleThinking: "app.thinking.toggle",
		externalEditor: "app.editor.external",
		followUp: "app.message.followUp",
		submit: "tui.input.submit",
		copy: "tui.input.copy",
		selectConfirm: "tui.select.confirm",
		selectCancel: "tui.select.cancel",
		deleteToLineEnd: "tui.editor.deleteToLineEnd",
	}),
);

// WARNING: isWSL in Pi's utils/wsl.js; asked only when a configured key meets a default that differs there.
let windowsKeys: boolean | undefined;

function usesWindowsKeys() {
	windowsKeys ??= detectWindowsKeys();

	return windowsKeys;
}

function detectWindowsKeys() {
	if (process.platform === "win32") return true;

	if (process.platform !== "linux") return false;

	if (process.env.WSL_DISTRO_NAME || process.env.WSL_INTEROP || process.env.WSLENV) return true;

	try {
		return /microsoft|wsl/i.test(readFileSync("/proc/version", "utf8"));
	} catch {
		return false;
	}
}

// WARNING: the keybindings of pi-subagents.json (docs/reference/settings.md) and Pi's keybindings.json take the same value: one key or a list of keys.
export function readKeyList(value: JsonValue | undefined) {
	const one = readJsonString(value);

	if (one !== undefined) return [one];
	const many = readJsonStringArray(value);

	return Array.isArray(value) && many?.length === value.length ? many : undefined;
}

function readJsonFile(path: string) {
	try {
		return readJsonObject(parseJson(readFileSync(path, "utf8").replace(/^\uFEFF/, "")));
	} catch {
		// WARNING: as in Pi (loadRawConfig in keybindings.js), a file that is missing or cannot be read or parsed overrides nothing.
		return {} satisfies JsonObject;
	}
}

function readUserBindings(agentDir: string) {
	const file: JsonObject = readJsonFile(join(agentDir, "keybindings.json"));
	const bindings = new Map<string, JsonValue | undefined>();

	for (const [name, value] of Object.entries(file)) {
		const action = LEGACY_NAMES.get(name) ?? name;

		if (action === name || !Object.hasOwn(file, action)) bindings.set(action, value);
	}

	return bindings;
}

export function readReservedKeys(agentDir: string) {
	const user = readUserBindings(agentDir);
	const reserved: ReservedKey[] = [];

	const add = (action: string, keys: readonly string[], windows?: boolean) => {
		for (const key of keys) {
			const canonical = canonicalKey(key);

			if (canonical !== undefined)
				reserved.push(windows === undefined ? { action, key: canonical } : { action, key: canonical, windows });
		}
	};

	for (const [action, defaults] of Object.entries(RESERVED_DEFAULTS)) {
		const keys = readKeyList(user.get(action));

		// WARNING: Pi keeps a user value only when every key passes its schema; any other value leaves the default.
		if (keys?.every(isSchemaKey)) add(action, keys);
		else if ("windows" in defaults) {
			add(action, defaults.windows, true);
			add(action, defaults.other, false);
		} else add(action, defaults);
	}

	return reserved;
}

export function reservedKeyFor(key: string, reserved: readonly ReservedKey[]) {
	return reserved.find(
		(entry) => sharesInput(key, entry.key) && (entry.windows === undefined || entry.windows === usesWindowsKeys()),
	);
}
