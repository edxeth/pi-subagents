import type { KeyId } from "@earendil-works/pi-tui";

// WARNING: mirrors parseKeyId and matchesKey in pi-tui's keys.js (1.10.0) and the key syntax of Pi's docs/keybindings.md; pi-tui exports no validator, and matchesKey returns false for a key it cannot parse. The canonical modifier order keeps this extension's defaults (alt+shift+s) as written.
const MODIFIERS = ["ctrl", "alt", "shift", "super"] as const;

// WARNING: each name as Pi's KeyIdSchema (core/keybindings/key-id-schema.js) spells it, with the name matchesKey knows the key by; the schema is case-sensitive, matchesKey is not.
const NAMED_KEYS = new Map([
	["escape", "escape"],
	["esc", "escape"],
	["enter", "enter"],
	["return", "enter"],
	["tab", "tab"],
	["space", "space"],
	["backspace", "backspace"],
	["delete", "delete"],
	["insert", "insert"],
	["clear", "clear"],
	["home", "home"],
	["end", "end"],
	["pageUp", "pageUp"],
	["pageDown", "pageDown"],
	["up", "up"],
	["down", "down"],
	["left", "left"],
	["right", "right"],
]);

const NAMED_KEYS_ANY_CASE = new Map([...NAMED_KEYS].map(([name, key]) => [name.toLowerCase(), key]));

const SYMBOL_KEYS = new Set("`-=[]\\;',./!@#$%^&*()_+|~{}:<>?");

// WARNING: SHIFTED_SYMBOL_KEYS in keys.js: an xterm modifyOtherKeys sequence for one of them carries Shift, and matchesKey takes it for the symbol with and without shift+.
const SHIFTED_SYMBOL_KEYS = new Set("~!@#$%^&*()_+|{}:<>?");

// WARNING: the legacy inputs matchesKey (keys.js 1.10.0) takes for two key ids at once: control bytes (rawCtrlChar), ESC plus a byte, raw 0x08 (Ctrl+Backspace on Windows Terminal, Backspace elsewhere) and \n (Enter without the Kitty protocol, Shift+Enter with it).
const SHARED_LEGACY_INPUTS: ReadonlyArray<readonly [input: string, keys: readonly string[]]> = [
	["\\t", ["tab", "ctrl+i"]],
	["\\r", ["enter", "ctrl+m"]],
	["\\n legacy", ["enter", "ctrl+j"]],
	["\\n kitty", ["shift+enter", "ctrl+j"]],
	["\\x1b", ["escape", "ctrl+["]],
	["\\x08", ["backspace", "ctrl+h"]],
	["\\x08 windows terminal", ["ctrl+backspace", "ctrl+h"]],
	["\\x1f", ["ctrl+-", "ctrl+_"]],
	["\\x1b\\r legacy", ["alt+enter", "ctrl+alt+m"]],
	["\\x1b\\b", ["alt+backspace", "ctrl+alt+h"]],
	["\\x1b\\x1f", ["ctrl+alt+-", "ctrl+alt+_"]],
	["\\x1bb", ["alt+left", "alt+b"]],
	["\\x1bf", ["alt+right", "alt+f"]],
	["\\x1bp", ["alt+up", "alt+p"]],
	["\\x1bn", ["alt+down", "alt+n"]],
];

function splitModifiers(text: string) {
	let base = text;
	const modifiers = new Set<string>();

	for (;;) {
		const modifier = MODIFIERS.find((name) => base.startsWith(`${name}+`));

		if (!modifier) return { base, modifiers };

		if (modifiers.has(modifier)) return undefined;
		modifiers.add(modifier);
		base = base.slice(modifier.length + 1);
	}
}

function isPlainKey(base: string) {
	return /^[a-z0-9]$|^f([1-9]|1[0-2])$/.test(base) || SYMBOL_KEYS.has(base);
}

// WARNING: KeyIdSchema: lowercase modifiers, each at most once, and a base key spelled as pi-tui's Key names it (pageUp).
export function isSchemaKey(text: string) {
	const split = splitModifiers(text);

	return split !== undefined && (NAMED_KEYS.has(split.base) || isPlainKey(split.base));
}

function parse(text: string) {
	const split = splitModifiers(text.toLowerCase());

	if (!split) return undefined;
	const { base, modifiers } = split;
	const key = NAMED_KEYS_ANY_CASE.get(base) ?? (isPlainKey(base) ? base : undefined);

	return key === undefined || !piCanMatch(key, modifiers) ? undefined : { key, modifiers };
}

// WARNING: matchesKey in keys.js (1.10.0) returns false for escape with any modifier, and clear has no Kitty form, so only its legacy shift and ctrl sequences carry a modifier.
function piCanMatch(key: string, modifiers: ReadonlySet<string>) {
	if (modifiers.size === 0) return true;

	if (key === "escape") return false;

	return key !== "clear" || (modifiers.size === 1 && (modifiers.has("shift") || modifiers.has("ctrl")));
}

function spell(key: string, modifiers: ReadonlySet<string>) {
	return [...MODIFIERS.filter((name) => modifiers.has(name)), key].join("+");
}

function isKeyId(text: string): text is KeyId {
	return parse(text) !== undefined;
}

export function canonicalKey(text: string) {
	const parsed = parse(text);
	const spelled = parsed && spell(parsed.key, parsed.modifiers);

	return spelled !== undefined && isKeyId(spelled) ? spelled : undefined;
}

// WARNING: the inputs a key takes, by name: its own encoded form, the shared legacy inputs above and the modifyOtherKeys form of a shifted symbol. A keyboard layout decides which symbol Shift and a key give (Kitty's shifted key, shift+1 against !); pi-tui keeps no layout table, so those pairs are not here.
function keyInputs(canonical: string) {
	const parsed = parse(canonical);
	const inputs = new Set([`key ${canonical}`]);

	for (const [input, keys] of SHARED_LEGACY_INPUTS) if (keys.includes(canonical)) inputs.add(input);

	if (parsed && SHIFTED_SYMBOL_KEYS.has(parsed.key)) {
		const shifted = new Set([...parsed.modifiers, "shift"]);

		inputs.add(`modifyOtherKeys ${spell(parsed.key, shifted)}`);
	}

	return inputs;
}

export function sharesInput(a: string, b: string) {
	const inputs = keyInputs(a);

	return [...keyInputs(b)].some((input) => inputs.has(input));
}
