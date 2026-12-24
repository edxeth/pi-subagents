import * as fc from "fast-check";
import { parseKeybindings } from "../extension-keybindings.ts";
import { canonicalKey, sharesInput } from "../key-ids.ts";
import { assert, describe, it } from "../../../test/support/index.ts";

const DEFAULTS = {
	"agents.list.toggle": ["alt+s"],
	"jobs.list.toggle": ["ctrl+alt+b"],
	"agents.panel.toggle": ["alt+shift+s"],
	"jobs.panel.toggle": ["alt+shift+j"],
} as const;

const ACTIONS = Object.keys(DEFAULTS).filter((id): id is keyof typeof DEFAULTS => id in DEFAULTS);

// WARNING: a small pool, so that keys collide often: across spellings, through shared legacy bytes and with the defaults.
const key = fc.constantFrom(
	"alt+s",
	"Shift+Alt+S",
	"ctrl+alt+b",
	"alt+shift+j",
	"ctrl+i",
	"tab",
	"ctrl+h",
	"backspace",
	"alt+b",
	"alt+left",
	"!",
	"shift+!",
	"ctrl+j",
	"shift+enter",
	"f5",
	"ctrl+shift+b",
	"x",
);

// WARNING: each action's keys, written in the file as one string when single says so and there is one key.
const config = fc.dictionary(
	fc.constantFrom(...ACTIONS),
	fc.record({ keys: fc.array(key, { maxLength: 3 }), single: fc.boolean() }),
	{
		maxKeys: 4,
	},
);

function fileOf(chosen: Partial<Record<(typeof ACTIONS)[number], { keys: string[]; single: boolean }>>) {
	return Object.fromEntries(
		Object.entries(chosen).map(([action, entry]) => [
			action,
			entry.single && entry.keys.length === 1 ? entry.keys[0] : entry.keys,
		]),
	);
}

const reserved = fc.array(
	fc.record({
		action: fc.constantFrom("app.clear", "tui.input.submit"),
		key: key.map((text) => canonicalKey(text) ?? text),
	}),
	{
		maxLength: 2,
	},
);

void describe("keybinding rules in pi-subagents.json (properties)", () => {
	void it("leaves no input to two actions, and gives each action its configured keys less the removed ones, or its default", () => {
		fc.assert(
			fc.property(config, reserved, (chosen, pi) => {
				const { bindings } = parseKeybindings(fileOf(chosen), "f", pi);
				const isReserved = (text: string) => pi.some((entry) => sharesInput(text, entry.key));

				for (const [index, first] of ACTIONS.entries()) {
					for (const second of ACTIONS.slice(index + 1)) {
						for (const a of bindings[first])
							for (const b of bindings[second]) assert.ok(!sharesInput(a, b), `${a} and ${b}`);
					}
				}

				for (const action of ACTIONS) {
					const configured = chosen[action]?.keys.map((text) => canonicalKey(text) ?? text);
					const allowed = configured?.filter((text) => !isReserved(text));

					const base: readonly string[] =
						configured === undefined || (configured.length > 0 && allowed?.length === 0)
							? DEFAULTS[action].filter((text) => !isReserved(text))
							: (allowed ?? []);

					assert.ok(
						bindings[action].every((text) => base.some((kept) => kept === text)),
						`${action}: ${bindings[action].join(", ")} within ${base.join(", ")}`,
					);

					for (const dropped of base.filter((text) => !bindings[action].some((held) => held === text))) {
						const holders = ACTIONS.filter((other) => other !== action);

						assert.ok(
							holders.some((other) => {
								const otherConfigured = chosen[other]?.keys ?? DEFAULTS[other];

								return [...otherConfigured, ...DEFAULTS[other]].some((text) =>
									sharesInput(dropped, canonicalKey(text) ?? text),
								);
							}),
							`${action} lost ${dropped} without another action holding it`,
						);
					}
				}
			}),
		);
	});
});
