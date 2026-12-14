import { type ExtensionAPI, type ExtensionUIContext, getAgentDir } from "@earendil-works/pi-coding-agent";
import type { KeyId } from "@earendil-works/pi-tui";
import { isJsonObject, type JsonValue, readJsonString, readJsonStringArray } from "../session/session-json.ts";
import { readSubagentsSettings } from "./subagents-settings-file.ts";

// WARNING: README (pi-subagents.json, keybindings) lists these action ids and defaults; the defaults are the keys this extension always had.
const DEFAULT_KEYS = {
	"subagents.overlay": ["alt+s"],
	"jobs.overlay": ["alt+j"],
	"agentsPanel.toggle": ["alt+shift+s"],
	"jobsPanel.toggle": ["alt+shift+j"],
} as const satisfies Record<string, readonly KeyId[]>;

export type KeyAction = keyof typeof DEFAULT_KEYS;

type Bindings = Record<KeyAction, readonly KeyId[]>;

const ACTIONS = Object.keys(DEFAULT_KEYS).filter((id): id is KeyAction => id in DEFAULT_KEYS);

// WARNING: mirrors parseKeyId in pi-tui's keys.js and the key syntax of Pi's docs/keybindings.md; pi-tui exports no validator, and matchesKey returns false for a key it cannot parse.
const MODIFIERS = ["ctrl", "shift", "alt", "super"] as const;

const NAMED_KEYS = new Set([
	"escape",
	"esc",
	"enter",
	"return",
	"tab",
	"space",
	"backspace",
	"delete",
	"insert",
	"clear",
	"home",
	"end",
	"pageup",
	"pagedown",
	"up",
	"down",
	"left",
	"right",
]);

const SYMBOL_KEYS = new Set("`-=[]\\;',./!@#$%^&*()_+|~{}:<>?");

const KEY_ALIASES = new Map([
	["esc", "escape"],
	["return", "enter"],
]);

function canonicalKey(text: string) {
	let rest = text.toLowerCase();
	const modifiers = new Set<string>();

	for (;;) {
		const modifier = MODIFIERS.find((name) => rest.startsWith(`${name}+`));

		if (!modifier) break;

		if (modifiers.has(modifier)) return undefined;
		modifiers.add(modifier);
		rest = rest.slice(modifier.length + 1);
	}

	const known =
		/^[a-z0-9]$/.test(rest) || /^f([1-9]|1[0-2])$/.test(rest) || NAMED_KEYS.has(rest) || SYMBOL_KEYS.has(rest);

	if (!known || !piCanMatch(KEY_ALIASES.get(rest) ?? rest, modifiers)) return undefined;

	return [...MODIFIERS.filter((name) => modifiers.has(name)), KEY_ALIASES.get(rest) ?? rest].join("+");
}

// WARNING: mirrors matchesKey in pi-tui's keys.js (1.10.0): it returns false for escape with any modifier, and clear has no Kitty form, so only its legacy shift and ctrl sequences carry a modifier.
function piCanMatch(key: string, modifiers: ReadonlySet<string>) {
	if (modifiers.size === 0) return true;

	if (key === "escape") return false;

	return key !== "clear" || (modifiers.size === 1 && (modifiers.has("shift") || modifiers.has("ctrl")));
}

function isKeyId(text: string): text is KeyId {
	return canonicalKey(text) !== undefined;
}

function keysFrom(value: JsonValue | undefined) {
	const one = readJsonString(value);

	if (one !== undefined) return [one];
	const many = readJsonStringArray(value);

	return Array.isArray(value) && many?.length === value.length ? many : undefined;
}

export function parseKeybindings(raw: JsonValue | undefined, where: string) {
	const bindings: Bindings = { ...DEFAULT_KEYS };
	const issues: string[] = [];

	if (raw === undefined) return { bindings, issues };

	if (!isJsonObject(raw)) {
		issues.push(`${where}: keybindings must be an object that maps action ids to keys; every action uses its default`);

		return { bindings, issues };
	}

	for (const [id, value] of Object.entries(raw)) {
		const action = ACTIONS.find((known) => known === id);

		if (!action) {
			issues.push(`${where}: keybindings has an unknown action "${id}" (known: ${ACTIONS.join(", ")})`);
			continue;
		}

		const keys = keysFrom(value);
		const fallback = `; ${action} uses its default ${DEFAULT_KEYS[action].join(", ")}`;

		if (!keys) {
			issues.push(`${where}: keybindings.${action} must be a key or a list of keys${fallback}`);
			continue;
		}

		const invalid = keys.find((key) => !isKeyId(key));

		if (invalid !== undefined) {
			issues.push(
				`${where}: keybindings.${action} has ${JSON.stringify(invalid)}, which is not a key Pi can match${fallback}`,
			);
			continue;
		}

		bindings[action] = [...new Map(keys.filter(isKeyId).map((key) => [canonicalKey(key), key])).values()];
	}

	return { bindings: withoutSharedKeys(bindings, where, issues), issues };
}

// WARNING: README (keybindings): a key two actions of this extension hold goes to neither, so one key press never runs two actions.
function withoutSharedKeys(bindings: Bindings, where: string, issues: string[]) {
	const holders = new Map<string, KeyAction[]>();

	for (const action of ACTIONS) {
		for (const key of bindings[action]) {
			const canonical = canonicalKey(key) ?? key;
			holders.set(canonical, [...(holders.get(canonical) ?? []), action]);
		}
	}

	const result: Bindings = { ...bindings };

	for (const [canonical, actions] of holders) {
		if (actions.length < 2) continue;
		issues.push(`${where}: keybindings binds ${canonical} to both ${actions.join(" and ")}; neither uses it`);

		for (const action of actions) result[action] = result[action].filter((key) => canonicalKey(key) !== canonical);
	}

	return result;
}

let loaded = parseKeybindings(undefined, "");

const reported = new Set<string>();

// WARNING: read once when the extension loads, so a change applies after /reload or a restart. A file that cannot be read gives the defaults and is reported by the panel collapse load at session start.
export function loadKeybindings(agentDir = getAgentDir()) {
	const read = readSubagentsSettings(agentDir);
	loaded = read.ok ? parseKeybindings(read.data.keybindings, read.path) : parseKeybindings(undefined, read.path);

	return loaded;
}

export function installKeybindings(pi: ExtensionAPI, agentDir?: string) {
	loadKeybindings(agentDir);

	pi.on("session_start", (_event, ctx) => reportKeybindingIssues(ctx.ui));
}

function reportKeybindingIssues(ui: Pick<ExtensionUIContext, "notify">) {
	for (const issue of loaded.issues) {
		if (reported.has(issue)) continue;
		reported.add(issue);
		ui.notify(`[pi-subagents] ${issue}`, "error");
	}
}

export function keysOf(action: KeyAction) {
	return loaded.bindings[action];
}

// WARNING: mirrors formatKeyText in Pi's keybinding-hints.js, which Pi does not export from its package root: Pi names alt "option" on macOS, and capitalizes each part for prose.
function formatKey(key: string, capitalize: boolean) {
	return key
		.split("+")
		.map((part) => (process.platform === "darwin" && part.toLowerCase() === "alt" ? "option" : part))
		.map((part) => (capitalize ? part.charAt(0).toUpperCase() + part.slice(1) : part))
		.join("+");
}

export function shortcutLabel(action: KeyAction) {
	const [first] = keysOf(action);

	return first === undefined ? undefined : formatKey(first, true);
}

export function shortcutKeyText(action: KeyAction) {
	const [first] = keysOf(action);

	return first === undefined ? undefined : formatKey(first, false);
}
