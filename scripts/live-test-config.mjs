import { chmodSync, copyFileSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import process from "node:process";
import { splitModelRef } from "../src/agents/model-refs.ts";
import { isJsonObject } from "../src/session/session-json.ts";

export const LIVE_PI_RUN_TIMEOUT_MS = 10 * 60_000;

const PRIVATE_DIR_MODE = 0o700;

const PRIVATE_FILE_MODE = 0o600;

export function splitLiveTestModel(ref) {
	const { model, thinking } = splitModelRef(ref);

	return { model, thinking };
}

export function requireLiveTestModel(env = process.env) {
	const ref = env.PI_SUBAGENT_LIVE_MODEL?.trim();

	if (!ref) {
		throw new Error("Set PI_SUBAGENT_LIVE_MODEL=provider/model[:thinking] before running this live test.");
	}

	return ref;
}

export function liveThinkingLine(ref) {
	const { thinking } = splitLiveTestModel(ref);

	return thinking === undefined ? "" : `thinking: ${thinking}\n`;
}

function normalizeLiveSettings(raw) {
	try {
		const settings = JSON.parse(raw);

		if (!isJsonObject(settings)) return raw;
		delete settings.packages;
		delete settings.theme;
		settings.quietStartup = false;

		return JSON.stringify(settings, null, "\t");
	} catch {
		return raw;
	}
}

export function copyLiveConfig(sourceDir, configDir, names) {
	try {
		mkdirSync(configDir, { recursive: true, mode: PRIVATE_DIR_MODE });
		chmodSync(configDir, PRIVATE_DIR_MODE);

		for (const name of names) {
			const source = join(sourceDir, name);

			if (!existsSync(source)) continue;
			const target = join(configDir, name);

			if (name === "settings.json") {
				writeFileSync(target, normalizeLiveSettings(readFileSync(source, "utf8")));
			} else {
				copyFileSync(source, target);
			}

			chmodSync(target, PRIVATE_FILE_MODE);
		}
	} catch (error) {
		rmSync(configDir, { recursive: true, force: true });
		throw error;
	}
}
