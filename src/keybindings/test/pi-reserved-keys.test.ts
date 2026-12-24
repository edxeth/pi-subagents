import { readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { canonicalKey } from "../key-ids.ts";
import { readReservedKeys } from "../pi-reserved-keys.ts";
import { assert, createTestDir, describe, it, join } from "../../../test/support/index.ts";

const PI_DIST = new URL(".", import.meta.resolve("@earendil-works/pi-coding-agent"));

interface PiKeybindings {
	KeybindingsManager: { create(agentDir: string): { getEffectiveConfig(): Record<string, string | string[]> } };
	useWindowsKeybindings(): boolean;
}

// WARNING: the installed Pi's own list, read from its source, is the oracle the mirror in pi-reserved-keys.ts must keep up with.
function piReservedActions() {
	const source = readFileSync(fileURLToPath(new URL("core/extensions/runner.js", PI_DIST)), "utf8");
	const list = /RESERVED_KEYBINDINGS_FOR_EXTENSION_CONFLICTS = \[([^\]]*)\]/.exec(source)?.[1] ?? "";

	return [...list.matchAll(/"([^"]+)"/g)].map((match) => match[1] ?? "");
}

async function piReservedKeys(agentDir: string) {
	const pi: PiKeybindings = await import(new URL("core/keybindings.js", PI_DIST).href);
	const effective = pi.KeybindingsManager.create(agentDir).getEffectiveConfig();

	return {
		windows: pi.useWindowsKeybindings(),
		keys: piReservedActions()
			.flatMap((action) => [effective[action] ?? []].flat().map((key) => `${action} ${canonicalKey(key) ?? key}`))
			.toSorted(),
	};
}

const PI_FILES = {
	none: undefined,
	"overrides, an old name and an empty list": JSON.stringify({
		"app.model.cycleBackward": "ctrl+shift+p",
		"tui.select.cancel": ["escape"],
		submit: "ctrl+enter",
		"app.exit": [],
	}),
	"an old name beside its new name": JSON.stringify({ selectModel: "alt+m", "app.model.select": "alt+n" }),
	"a value Pi's schema refuses": JSON.stringify({ "app.clear": "Ctrl+X", "app.tools.expand": ["ctrl+y", "hyper+o"] }),
	"a file that is no JSON": "{",
};

void describe("the keys Pi keeps from extensions", () => {
	for (const [name, file] of Object.entries(PI_FILES)) {
		void it(`match the installed Pi's reserved actions and effective keys: keybindings.json with ${name}`, async () => {
			const dir = createTestDir();

			if (file !== undefined) writeFileSync(join(dir, "keybindings.json"), file);
			const pi = await piReservedKeys(dir);

			const ours = readReservedKeys(dir)
				.filter((entry) => entry.windows === undefined || entry.windows === pi.windows)
				.map((entry) => `${entry.action} ${entry.key}`)
				.toSorted();

			assert.deepEqual(ours, pi.keys);
		});
	}
});
