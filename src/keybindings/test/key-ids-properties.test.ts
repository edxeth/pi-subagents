import * as fc from "fast-check";
import { setKittyProtocolActive } from "@earendil-works/pi-tui";
import { canonicalKey, sharesInput } from "../key-ids.ts";
import { piMatchesKey } from "./pi-key-match.fixture.ts";
import { afterEach, assert, describe, it } from "../../../test/support/index.ts";

const MODIFIERS = ["ctrl", "alt", "shift", "super"] as const;

const NAMED = [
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
	"pageUp",
	"pageDown",
	"up",
	"down",
	"left",
	"right",
];

const SYMBOLS = "`-=[]\\;',./!@#$%^&*()_+|~{}:<>?".split("");

const LETTERS = "abcdefghijklmnopqrstuvwxyz0123456789".split("");

const FUNCTION_KEYS = Array.from({ length: 12 }, (_, index) => `f${index + 1}`);

const BASES = [...NAMED, ...SYMBOLS, ...LETTERS, ...FUNCTION_KEYS];

// WARNING: Kitty's CSI-u and xterm's functional forms by base key, from the Kitty keyboard protocol spec, not from pi-tui.
const CODEPOINTS = new Map(
	Object.entries({
		escape: 27,
		esc: 27,
		enter: 13,
		return: 13,
		tab: 9,
		space: 32,
		backspace: 127,
	}),
);

const ARROWS = new Map(Object.entries({ up: "A", down: "B", right: "C", left: "D" }));

const TILDE = new Map(
	Object.entries({
		insert: 2,
		delete: 3,
		pageup: 5,
		pagedown: 6,
		home: 7,
		end: 8,
		f1: 11,
		f2: 12,
		f3: 13,
		f4: 14,
		f5: 15,
		f6: 17,
		f7: 18,
		f8: 19,
		f9: 20,
		f10: 21,
		f11: 23,
		f12: 24,
	}),
);

const BITS = new Map(Object.entries({ shift: 1, alt: 2, ctrl: 4, super: 8 }));

function modifierValue(modifiers: readonly string[]) {
	return 1 + modifiers.reduce((sum, name) => sum + (BITS.get(name) ?? 0), 0);
}

function split(key: string) {
	const parts = key.toLowerCase().split("+");
	const base = key.endsWith("+") ? "+" : (parts.at(-1) ?? "");

	return { base, modifiers: parts.slice(0, key.endsWith("+") ? -2 : -1) };
}

const CLEAR = new Map([
	["", "\u001b[E"],
	["shift", "\u001b[e"],
	["ctrl", "\u001bOe"],
]);

// WARNING: the one sequence a Kitty terminal sends for the key; clear has no Kitty form, so it gets its legacy one.
function kittySequence(key: string) {
	const { base, modifiers } = split(key);
	const mod = modifierValue(modifiers);
	const arrow = ARROWS.get(base);
	const tilde = TILDE.get(base);

	if (base === "clear") return CLEAR.get(modifiers.join("+"));

	if (arrow !== undefined) return `\u001b[1;${mod}${arrow}`;

	if (tilde !== undefined) return `\u001b[${tilde};${mod}~`;

	return `\u001b[${CODEPOINTS.get(base) ?? base.charCodeAt(0)};${mod}u`;
}

function xtermSequences(key: string) {
	const { base, modifiers } = split(key);
	const code = CODEPOINTS.get(base) ?? (base.length === 1 ? base.charCodeAt(0) : undefined);

	if (code === undefined) return [];

	return [modifierValue(modifiers), modifierValue([...modifiers, "shift"])].map((mod) => `\u001b[27;${mod};${code}~`);
}

const LEGACY = [
	...Array.from({ length: 128 }, (_, code) => String.fromCharCode(code)),
	...Array.from({ length: 128 }, (_, code) => `\u001b${String.fromCharCode(code)}`),
	..."ABCDEFHPQRSZabcde".split("").flatMap((letter) => [`\u001b[${letter}`, `\u001bO${letter}`]),
	..."ABCDEFHMPQRSabcde".split("").map((letter) => `\u001bO${letter}`),
	..."ABCDE".split("").map((letter) => `\u001b[[${letter}`),
	...Array.from({ length: 24 }, (_, index) => ["~", "$", "^"].map((end) => `\u001b[${index + 1}${end}`)).flat(),
	"\u001b[[5~",
	"\u001b[[6~",
];

const MODES = [
	{ kitty: false, windowsTerminal: false },
	{ kitty: true, windowsTerminal: false },
	{ kitty: false, windowsTerminal: true },
	{ kitty: true, windowsTerminal: true },
];

function inMode<T>(mode: (typeof MODES)[number], run: () => T) {
	setKittyProtocolActive(mode.kitty);

	if (mode.windowsTerminal) process.env.WT_SESSION = "1";
	else delete process.env.WT_SESSION;

	return run();
}

// WARNING: the independent oracle: some input in some terminal mode that pi-tui's matchesKey takes for both keys.
function piMatchesOneInputForBoth(a: string, b: string) {
	const sequences = [
		...LEGACY,
		...[a, b].flatMap((key) => [kittySequence(key), kittySequence(`shift+${key}`)]),
		...xtermSequences(a),
		...xtermSequences(b),
	];

	return MODES.some((mode) =>
		inMode(mode, () =>
			sequences.some((sequence) => sequence !== undefined && piMatchesKey(sequence, a) && piMatchesKey(sequence, b)),
		),
	);
}

function spelled(modifiers: readonly string[], base: string, upper: readonly boolean[]) {
	return [...modifiers, base].map((part, index) => (upper[index] ? part.toUpperCase() : part)).join("+");
}

const modifierList = fc.shuffledSubarray([...MODIFIERS]);

const keyParts = fc.record({
	modifiers: modifierList,
	base: fc.constantFrom(...BASES),
	upper: fc.array(fc.boolean(), { minLength: 5, maxLength: 5 }),
});

const anyKey = keyParts.map(({ modifiers, base, upper }) => spelled(modifiers, base, upper));

const junk = fc.oneof(
	fc.string({ maxLength: 12 }),
	fc
		.tuple(modifierList, fc.constantFrom("f13", "hyper", "", "jj", "ü", "page up", "f0"))
		.map(([modifiers, base]) => [...modifiers, base].join("+")),
	fc.tuple(fc.constantFrom(...MODIFIERS), anyKey).map(([modifier, key]) => `${modifier}+${modifier}+${key}`),
	fc.tuple(fc.constantFrom("hyper", "meta", "cmd"), anyKey).map(([modifier, key]) => `${modifier}+${key}`),
);

// WARNING: keys whose legacy and xterm forms can overlap others: the bytes ctrl and alt make of these letters and symbols, and shifted symbols.
const NEAR_BASES = [
	"a",
	"b",
	"f",
	"h",
	"i",
	"j",
	"m",
	"n",
	"p",
	"[",
	"]",
	"\\",
	"-",
	"_",
	"!",
	"+",
	"=",
	"~",
	"?",
	"1",
	"2",
	"enter",
	"tab",
	"escape",
	"backspace",
	"space",
	"left",
	"right",
	"up",
	"down",
	"home",
];

const MODIFIER_SETS = Array.from({ length: 16 }, (_, bits) =>
	MODIFIERS.filter((_modifier, index) => bits & (1 << index)),
);

const NEAR_KEYS = [
	...new Set(
		MODIFIER_SETS.flatMap((modifiers) =>
			NEAR_BASES.flatMap((base) => canonicalKey([...modifiers, base].join("+")) ?? []),
		),
	),
];

// WARNING: every input that matchesKey takes for two or more of NEAR_KEYS in some terminal mode, found by brute force.
function sharedInputGroups() {
	const inputs = new Set([...LEGACY, ...NEAR_KEYS.flatMap(xtermSequences)]);
	const groups: string[][] = [];

	for (const mode of MODES) {
		inMode(mode, () => {
			for (const input of inputs) {
				const keys = NEAR_KEYS.filter((key) => piMatchesKey(input, key));

				if (keys.length > 1) groups.push(keys);
			}
		});
	}

	return groups;
}

function claimedPairs() {
	return NEAR_KEYS.flatMap((a, index) =>
		NEAR_KEYS.slice(index + 1).flatMap((b) => (sharesInput(a, b) ? [[a, b] as const] : [])),
	);
}

afterEach(() => {
	setKittyProtocolActive(false);
	delete process.env.WT_SESSION;
});

void describe("key ids: the canonical spelling and the inputs a key shares (properties)", () => {
	void it("gives one canonical spelling whatever the modifier order and case, and a canonical key is its own canonical form", () => {
		fc.assert(
			fc.property(
				keyParts,
				fc.array(fc.boolean(), { minLength: 5, maxLength: 5 }),
				({ modifiers, base, upper }, other) => {
					const canonical = canonicalKey(spelled(modifiers, base, upper));
					const reordered = canonicalKey(spelled(modifiers.toReversed(), base, other));

					assert.equal(reordered, canonical);

					if (canonical !== undefined) assert.equal(canonicalKey(canonical), canonical);
				},
			),
		);
	});

	void it("accepts exactly the keys pi-tui's matchesKey takes on their own Kitty sequence, and the canonical spelling takes the same inputs", () => {
		fc.assert(
			fc.property(anyKey, fc.constantFrom(...MODES), (key, mode) => {
				const canonical = canonicalKey(key);
				const sequence = kittySequence(key);

				inMode(mode, () => {
					assert.equal(canonical !== undefined, sequence !== undefined && piMatchesKey(sequence, key), key);

					if (canonical === undefined) return;

					for (const input of [...LEGACY, sequence, ...xtermSequences(key)]) {
						if (input !== undefined)
							assert.equal(
								piMatchesKey(input, canonical),
								piMatchesKey(input, key),
								`${key} on ${JSON.stringify(input)}`,
							);
					}
				});
			}),
		);
	});

	void it("rejects a string that is no key id, and pi-tui's matchesKey takes no input for it", () => {
		fc.assert(
			fc.property(junk, anyKey, (text, other) => {
				fc.pre(canonicalKey(text) === undefined);

				for (const input of [...LEGACY, kittySequence(other)]) {
					if (input !== undefined)
						assert.equal(piMatchesKey(input, text), false, `${text} on ${JSON.stringify(input)}`);
				}
			}),
		);
	});

	void it("says two keys share an input whenever pi-tui's matchesKey takes one input for both, in any terminal mode (every such pair of the keys near a legacy byte)", () => {
		const missed = sharedInputGroups().flatMap((keys) =>
			keys.flatMap((a) => keys.filter((b) => !sharesInput(a, b)).map((b) => `${a} and ${b}`)),
		);

		assert.deepEqual([...new Set(missed)], []);
	});

	void it("says two keys share an input only when pi-tui's matchesKey takes one encoded input for both (layout-dependent shifted keys aside)", () => {
		const pair = fc.oneof(
			fc.constantFrom(...claimedPairs()),
			fc.tuple(fc.constantFrom(...NEAR_KEYS), anyKey),
			fc.tuple(anyKey, anyKey),
		);

		fc.assert(
			fc.property(pair, ([first, second]) => {
				const a = canonicalKey(first);
				const b = canonicalKey(second);

				fc.pre(a !== undefined && b !== undefined);
				assert.equal(sharesInput(a, b), piMatchesOneInputForBoth(a, b), `${a} and ${b}`);
			}),
		);
	});
});
