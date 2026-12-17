import { type ExtensionAPI, type ExtensionUIContext, getAgentDir } from "@earendil-works/pi-coding-agent";
import type { KeyId } from "@earendil-works/pi-tui";
import {
	isJsonObject,
	type JsonObject,
	type JsonValue,
	readJsonString,
	readJsonStringArray,
} from "../session/session-json.ts";
import { canonicalKey, sharesInput } from "./key-ids.ts";
import { type ReservedKey, readReservedKeys, reservedKeyFor } from "./pi-reserved-keys.ts";
import { readSubagentsSettings } from "./subagents-settings-file.ts";

// WARNING: README (pi-subagents.json, keybindings) lists these action ids and defaults; the defaults are the keys this extension always had.
const DEFAULT_KEYS = {
	"agents.list.toggle": ["alt+s"],
	"agents.panel.toggle": ["alt+shift+s"],
	"jobs.list.toggle": ["alt+j"],
	"jobs.panel.toggle": ["alt+shift+j"],
} as const satisfies Record<string, readonly KeyId[]>;

export type KeyAction = keyof typeof DEFAULT_KEYS;

type Bindings = Record<KeyAction, readonly KeyId[]>;

const ACTIONS = Object.keys(DEFAULT_KEYS).filter((id): id is KeyAction => id in DEFAULT_KEYS);

function keysFrom(value: JsonValue | undefined) {
	const one = readJsonString(value);

	if (one !== undefined) return [one];
	const many = readJsonStringArray(value);

	return Array.isArray(value) && many?.length === value.length ? many : undefined;
}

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

		const keys = keysFrom(value);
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
	const kept = keys.filter((key) => {
		const hit = reservedKeyFor(key, reserved);

		if (hit)
			issues.push(`${where}: ${key} for ${action} is a key Pi keeps for ${hit.action}; ${action} does not use it`);

		return !hit;
	});

	return kept;
}

export function parseKeybindings(raw: JsonValue | undefined, where: string, reserved: readonly ReservedKey[]) {
	const issues: string[] = [];
	const configured = configuredKeys(raw, where, issues);
	const bindings: Partial<Bindings> = {};

	for (const action of ACTIONS) {
		const chosen = configured[action];
		const kept = chosen === undefined ? [] : withoutReservedKeys(action, chosen, reserved, where, issues);

		bindings[action] =
			chosen === undefined || (chosen.length > 0 && kept.length === 0)
				? withoutReservedKeys(action, DEFAULT_KEYS[action], reserved, where, issues)
				: kept;
	}

	return { bindings: withoutSharedKeys({ ...DEFAULT_KEYS, ...bindings }, where, issues), issues };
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

const reported = new Set<string>();

// WARNING: read once when the extension loads, so a change applies after /reload or a restart. A file that cannot be read gives the defaults and is reported by the panel collapse load at session start.
export function loadKeybindings(agentDir = getAgentDir()) {
	const read = readSubagentsSettings(agentDir);
	const reserved = readReservedKeys(agentDir);
	loaded = parseKeybindings(read.ok ? read.data.keybindings : undefined, read.path, reserved);

	return loaded;
}

// WARNING: README (keybindings): the keybindings value with each action it leaves out added with its default key, for a value that is missing or an object; undefined when nothing is missing or the value is the operator's to fix.
export function withKeyDefaults(settings: JsonObject) {
	const raw = settings.keybindings;

	if (raw !== undefined && !isJsonObject(raw)) return undefined;
	const value: JsonObject = { ...raw };
	const added = ACTIONS.filter((action) => !Object.hasOwn(value, action));

	if (added.length === 0) return undefined;

	for (const action of added) {
		const keys = DEFAULT_KEYS[action];

		value[action] = keys.length === 1 ? keys[0] : [...keys];
	}

	return { key: "keybindings", value, added: added.map((action) => `keybindings.${action}`) };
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
let keyTextPlatform: NodeJS.Platform | undefined;

export function setKeyTextPlatformForTest(platform: NodeJS.Platform | undefined) {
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
