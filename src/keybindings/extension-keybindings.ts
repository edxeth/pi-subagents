import { type ExtensionAPI, getAgentDir } from "@earendil-works/pi-coding-agent";
import { type KeyId, matchesKey } from "@earendil-works/pi-tui";
import { isJsonObject, type JsonValue } from "../session/session-json.ts";
import { canonicalKey, sharesInput } from "./key-ids.ts";
import { readKeyList, type ReservedKey, readReservedKeys, reservedKeyFor } from "./pi-reserved-keys.ts";
import type { SettingDefaults } from "../settings/settings-defaults.ts";
import { readSubagentsSettings } from "../settings/subagents-settings-file.ts";

const SETTINGS_KEY = "keybindings";

// WARNING: README (pi-subagents.json, keybindings) lists these action ids and defaults; the defaults are the keys this extension always had.
const DEFAULT_KEYS = {
	"agents.list.toggle": ["alt+s"],
	"agents.panel.toggle": ["alt+shift+s"],
	"jobs.list.toggle": ["ctrl+alt+b"],
	"jobs.panel.toggle": ["alt+shift+j"],
} as const satisfies Record<string, readonly KeyId[]>;

export type KeyAction = keyof typeof DEFAULT_KEYS;

type Bindings = Record<KeyAction, readonly KeyId[]>;

const ACTIONS = Object.keys(DEFAULT_KEYS).filter((id): id is KeyAction => id in DEFAULT_KEYS);

function configuredKeys(raw: JsonValue | undefined, where: string, issues: string[]) {
	const configured: Partial<Record<KeyAction, KeyId[]>> = {};

	if (raw === undefined) return configured;

	if (!isJsonObject(raw)) {
		issues.push(`${where}: keybindings must be an object that maps action ids to keys; every action uses its default`);

		return configured;
	}

	for (const [id, value] of Object.entries(raw)) {
		const action = ACTIONS.find((known) => known === id);

		if (!action) {
			issues.push(`${where}: keybindings has an unknown action "${id}" (known: ${ACTIONS.join(", ")})`);
			continue;
		}

		const keys = readKeyList(value);
		const fallback = `; ${action} uses its default ${DEFAULT_KEYS[action].join(", ")}`;

		if (!keys) {
			issues.push(`${where}: keybindings.${action} must be a key or a list of keys${fallback}`);
			continue;
		}

		const canonical = keys.map((key) => ({ key, canonical: canonicalKey(key) }));
		const invalid = canonical.find((entry) => entry.canonical === undefined);

		if (invalid !== undefined) {
			issues.push(
				`${where}: keybindings.${action} has ${JSON.stringify(invalid.key)}, which is not a key Pi can match${fallback}`,
			);
			continue;
		}

		configured[action] = [...new Set(canonical.flatMap((entry) => entry.canonical ?? []))];
	}

	return configured;
}

// WARNING: README (keybindings): Pi skips an extension key that equals a key of its reserved actions as a string only, so another spelling of a reserved key (return, esc, ctrl+shift+p) is caught here. An action left without keys by this falls back to its default.
function withoutReservedKeys(
	action: KeyAction,
	keys: readonly KeyId[],
	reserved: readonly ReservedKey[],
	where: string,
	issues: string[],
) {
	return keys.filter((key) => {
		const hit = reservedKeyFor(key, reserved);

		if (hit)
			issues.push(`${where}: ${key} for ${action} is a key Pi keeps for ${hit.action}; ${action} does not use it`);

		return !hit;
	});
}

export function parseKeybindings(raw: JsonValue | undefined, where: string, reserved: readonly ReservedKey[]) {
	const issues: string[] = [];
	const configured = configuredKeys(raw, where, issues);
	const bindings: Bindings = { ...DEFAULT_KEYS };

	for (const action of ACTIONS) {
		const chosen = configured[action];
		const kept = chosen === undefined ? [] : withoutReservedKeys(action, chosen, reserved, where, issues);

		bindings[action] =
			chosen === undefined || (chosen.length > 0 && kept.length === 0)
				? withoutReservedKeys(action, DEFAULT_KEYS[action], reserved, where, issues)
				: kept;
	}

	return { bindings: withoutSharedKeys(bindings, where, issues), issues };
}

// WARNING: README (keybindings): a key two actions of this extension hold goes to neither, so one key press never runs two actions; two spellings pi-tui matches on one input count as one key.
function withoutSharedKeys(bindings: Bindings, where: string, issues: string[]) {
	const removed = new Map<KeyAction, Set<string>>(ACTIONS.map((action) => [action, new Set()]));

	for (const [index, first] of ACTIONS.entries()) {
		for (const second of ACTIONS.slice(index + 1)) {
			for (const a of bindings[first]) {
				for (const b of bindings[second]) {
					if (!sharesInput(a, b)) continue;
					removed.get(first)?.add(a);
					removed.get(second)?.add(b);
					issues.push(
						a === b
							? `${where}: keybindings binds ${a} to both ${first} and ${second}; neither uses it`
							: `${where}: keybindings binds ${a} to ${first} and ${b} to ${second}, which Pi matches as one key press; neither uses it`,
					);
				}
			}
		}
	}

	const result = { ...bindings };

	for (const action of ACTIONS) result[action] = bindings[action].filter((key) => !removed.get(action)?.has(key));

	return result;
}

let loaded = parseKeybindings(undefined, "", []);

// WARNING: read once when the extension loads, so a change applies after /reload or a restart. README (keybindings): a file that cannot be read, or a bad entry, gives the default without a notice; the issues explain each fallback to code and tests only.
export function loadKeybindings() {
	const agentDir = getAgentDir();
	const read = readSubagentsSettings(agentDir);
	const reserved = readReservedKeys(agentDir);
	loaded = parseKeybindings(read.ok ? read.data[SETTINGS_KEY] : undefined, read.path, reserved);

	return loaded;
}

export const KEYBINDING_DEFAULTS: SettingDefaults = {
	key: SETTINGS_KEY,
	entries: Object.fromEntries(
		ACTIONS.map((action) => {
			const keys = DEFAULT_KEYS[action];

			return [action, keys.length === 1 ? keys[0] : [...keys]];
		}),
	),
};

function keysOf(action: KeyAction) {
	return loaded.bindings[action];
}

export function registerActionShortcuts(
	pi: ExtensionAPI,
	action: KeyAction,
	shortcut: Parameters<ExtensionAPI["registerShortcut"]>[1],
) {
	for (const key of keysOf(action)) pi.registerShortcut?.(key, shortcut);
}

export function pressesActionKey(data: string, action: KeyAction) {
	return keysOf(action).some((key) => matchesKey(data, key));
}

// WARNING: mirrors formatKeyText in Pi's keybinding-hints.js, which Pi does not export from its package root: Pi names alt "option" on macOS, and capitalizes each part for prose.
let keyTextPlatform: NodeJS.Platform | undefined;

export function setKeyTextPlatform(platform: NodeJS.Platform | undefined) {
	keyTextPlatform = platform;
}

function formatKey(key: string, capitalize: boolean) {
	const platform = keyTextPlatform ?? process.platform;

	return key
		.split("+")
		.map((part) => (platform === "darwin" && part.toLowerCase() === "alt" ? "option" : part))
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
