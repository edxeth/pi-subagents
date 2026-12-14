import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import {
	isJsonObject,
	type JsonValue,
	parseJson,
	readJsonString,
	readJsonStringArray,
} from "../session/session-json.ts";
import { canonicalKey, sharesInput } from "./key-ids.ts";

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

// WARNING: KeyIdSchema in Pi's core/keybindings/key-id-schema.js: lowercase modifiers, each at most once, and a base key spelled as pi-tui's Key names it (pageUp). Pi keeps a user value only when every key passes; any other value leaves the default.
const SCHEMA_KEY =
	/^((?:(?:ctrl|shift|alt|super)\+){0,4})([a-z0-9]|f[1-9]|f1[0-2]|escape|esc|enter|return|tab|space|backspace|delete|insert|clear|home|end|pageUp|pageDown|up|down|left|right|[`\-=[\]\\;',./!@#$%^&*()_+|~{}:<>?])$/;

function schemaAccepts(key: string) {
	const match = SCHEMA_KEY.exec(key);
	const modifiers = match?.[1]?.split("+").filter(Boolean) ?? [];

	return match !== null && new Set(modifiers).size === modifiers.length;
}

function userKeys(value: JsonValue | undefined) {
	const one = readJsonString(value);
	const many = readJsonStringArray(value);
	const keys = one === undefined ? (Array.isArray(value) && many?.length === value.length ? many : undefined) : [one];

	return keys?.every(schemaAccepts) ? keys : undefined;
}

function readUserBindings(agentDir: string) {
	const path = join(agentDir, "keybindings.json");

	if (!existsSync(path)) return new Map<string, JsonValue | undefined>();

	try {
		const parsed = parseJson(readFileSync(path, "utf8").replace(/^\uFEFF/, ""));

		if (!isJsonObject(parsed)) return new Map<string, JsonValue | undefined>();
		const bindings = new Map<string, JsonValue | undefined>();

		for (const [name, value] of Object.entries(parsed)) {
			const action = LEGACY_NAMES.get(name) ?? name;

			if (action !== name && Object.hasOwn(parsed, action)) continue;
			bindings.set(action, value);
		}

		return bindings;
	} catch {
		return new Map<string, JsonValue | undefined>();
	}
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
		const keys = userKeys(user.get(action));

		if (keys) add(action, keys);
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
