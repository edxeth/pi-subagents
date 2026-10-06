import { chmodSync, copyFileSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import process from "node:process";
import { isJsonObject } from "../src/session/session-json.ts";

/** Thinking levels pi accepts after the last `:` of a model ref. */
const THINKING_LEVELS = new Set(["off", "minimal", "low", "medium", "high", "xhigh"]);

/** Upper bound for one `pi -p` run so a hung model call cannot block a live suite. */
export const LIVE_PI_RUN_TIMEOUT_MS = 10 * 60_000;

/** Owner-only modes: the copied config contains provider credentials. */
const PRIVATE_DIR_MODE = 0o700;

const PRIVATE_FILE_MODE = 0o600;

/**
 * Split a `provider/model[:thinking]` ref. A trailing `:level` is the thinking
 * level only when it names one; other colons stay part of the model id.
 *
 * @param {string} ref
 * @returns {{ model: string, thinking: string | undefined }}
 */
export function splitLiveTestModel(ref) {
	const colon = ref.lastIndexOf(":");
	const suffix = colon === -1 ? undefined : ref.slice(colon + 1);

	if (suffix !== undefined && THINKING_LEVELS.has(suffix)) {
		return { model: ref.slice(0, colon), thinking: suffix };
	}

	return { model: ref, thinking: undefined };
}

/**
 * The caller-selected live model ref. There is deliberately no fallback:
 * model refs belong to each user's pi config, so a missing value fails before
 * any temp dir, pane, or process is created.
 *
 * @param {NodeJS.ProcessEnv} [env]
 * @returns {string}
 */
export function requireLiveTestModel(env = process.env) {
	const ref = env.PI_SUBAGENT_LIVE_MODEL?.trim();

	if (!ref) {
		throw new Error("Set PI_SUBAGENT_LIVE_MODEL=provider/model[:thinking] before running this live test.");
	}

	return ref;
}

/**
 * Child-agent frontmatter line carrying the thinking level of the live model
 * ref, so a child runs at the level the caller selected. Empty when the ref has
 * no thinking suffix.
 *
 * @param {string} ref
 * @returns {string}
 */
export function liveThinkingLine(ref) {
	const { thinking } = splitLiveTestModel(ref);

	return thinking === undefined ? "" : `thinking: ${thinking}\n`;
}

/**
 * Rewrite copied user settings so a live test boots a controlled pi surface.
 *
 * - `packages` is dropped: copied user packages make every fresh-config pi
 *   start run bun installs and git clones, adding tens of network-dependent
 *   seconds that the live tests neither control nor test.
 * - `quietStartup` is forced off: pi hides its startup header and model-scope
 *   text when it is true, and herdr/TUI readiness gates match on that text, so
 *   a copied true value makes those gates time out no matter how long they
 *   wait (verified live 2026-10-05: TUI fully rendered, zero markers at 60s).
 *
 * Everything else is preserved. An unparseable file is copied raw so setup
 * behaves as it did before this normalization existed.
 *
 * @param {string} raw
 * @returns {string}
 */
function normalizeLiveSettings(raw) {
	try {
		const settings = JSON.parse(raw);

		if (!isJsonObject(settings)) return raw;
		delete settings.packages;
		settings.quietStartup = false;

		return JSON.stringify(settings, null, "\t");
	} catch {
		return raw;
	}
}

/**
 * Copy the named config files into a private config dir. Files that carry
 * credentials (auth.json) stay owner-only even when the source is more open.
 * settings.json is written normalized (see normalizeLiveSettings). On failure
 * the config dir is removed and the error rethrown.
 *
 * @param {string} sourceDir
 * @param {string} configDir
 * @param {readonly string[]} names
 */
export function copyLiveConfig(sourceDir, configDir, names) {
	try {
		mkdirSync(configDir, { recursive: true, mode: PRIVATE_DIR_MODE });
		chmodSync(configDir, PRIVATE_DIR_MODE);

		for (const name of names) {
			const source = join(sourceDir, name);

			if (!existsSync(source)) continue;
			const target = join(configDir, name);

			// settings.json is written normalized; see normalizeLiveSettings for
			// why a live test must not inherit the caller's packages or
			// quietStartup value.
			if (name === "settings.json") {
				writeFileSync(target, normalizeLiveSettings(readFileSync(source, "utf8")));
			} else {
				copyFileSync(source, target);
			}

			chmodSync(target, PRIVATE_FILE_MODE);
		}
	} catch (error) {
		// A partial copy must not leave credentials behind.
		rmSync(configDir, { recursive: true, force: true });
		throw error;
	}
}
