import { existsSync } from "node:fs";
import { getAgentDir } from "@earendil-works/pi-coding-agent";
import { type JsonObject, readJsonBoolean } from "../session/session-json.ts";
import { readSubagentsSettings, writeSubagentsSettings } from "../settings/subagents-settings-file.ts";

const ORCHESTRATOR_DEFAULT_KEY = "orchestratorDefault";

type OrchestratorSavedDefaultSource = "saved" | "missing" | "error";

type OrchestratorEffectiveDefaultSource = "env" | "saved" | "missing" | "invalid-env" | "error";

export interface OrchestratorGlobalConfig {
	path: string;
	savedDefault: boolean;
	source: OrchestratorSavedDefaultSource;
	error?: string;
}

export interface OrchestratorEffectiveDefault {
	value: boolean;
	source: OrchestratorEffectiveDefaultSource;
	error?: string;
}

interface OrchestratorConfigWriteResult {
	ok: boolean;
	path: string;
	error?: string;
}

interface LoadedConfigFile {
	path: string;
	data: JsonObject;
	config: OrchestratorGlobalConfig;
}

function loadConfigFile(agentDir = getAgentDir()) {
	const read = readSubagentsSettings(agentDir);
	const path = read.path;

	if (!read.ok) {
		return {
			path,
			data: {},
			config: { path, savedDefault: false, source: "error", error: read.error },
		} satisfies LoadedConfigFile;
	}

	if (!read.exists) {
		return {
			path,
			data: {},
			config: { path, savedDefault: false, source: "missing" },
		} satisfies LoadedConfigFile;
	}

	const rawDefault = read.data[ORCHESTRATOR_DEFAULT_KEY];
	const savedDefault = readJsonBoolean(rawDefault);

	if (rawDefault !== undefined && savedDefault === undefined) {
		const message = `Could not read ${path}: ${ORCHESTRATOR_DEFAULT_KEY} must be a boolean`;

		return {
			path,
			data: {},
			config: { path, savedDefault: false, source: "error", error: message },
		} satisfies LoadedConfigFile;
	}

	return {
		path,
		data: read.data,
		config: {
			path,
			savedDefault: savedDefault ?? false,
			source: savedDefault === undefined ? "missing" : "saved",
		},
	} satisfies LoadedConfigFile;
}

export function loadOrchestratorGlobalConfig(agentDir = getAgentDir()) {
	return loadConfigFile(agentDir).config;
}

export function resolveOrchestratorEffectiveDefault(
	env: Record<string, string | undefined> = process.env,
	agentDir = getAgentDir(),
) {
	const config = loadOrchestratorGlobalConfig(agentDir);
	const rawEnv = env.PI_ORCHESTRATOR_MODE;

	if (rawEnv !== undefined) {
		if (rawEnv === "1" || rawEnv === "0") {
			const effective: OrchestratorEffectiveDefault = { value: rawEnv === "1", source: "env" };

			if (config.error) effective.error = config.error;

			return effective;
		}

		return {
			value: false,
			source: "invalid-env",
			error: `PI_ORCHESTRATOR_MODE must be "1" or "0" (got ${JSON.stringify(rawEnv)}).`,
		} satisfies OrchestratorEffectiveDefault;
	}

	if (config.source === "saved")
		return { value: config.savedDefault, source: "saved" } satisfies OrchestratorEffectiveDefault;

	if (config.source === "error")
		return { value: false, source: "error", error: config.error } satisfies OrchestratorEffectiveDefault;

	return { value: false, source: "missing" } satisfies OrchestratorEffectiveDefault;
}

export function saveOrchestratorGlobalDefault(enabled: boolean, agentDir = getAgentDir()) {
	const loaded = loadConfigFile(agentDir);

	if (loaded.config.source === "error" && existsSync(loaded.path)) {
		return { ok: false, path: loaded.path, error: loaded.config.error } satisfies OrchestratorConfigWriteResult;
	}

	const read = readSubagentsSettings(agentDir);

	if (!read.ok) return { ok: false, path: read.path, error: read.error } satisfies OrchestratorConfigWriteResult;

	return writeSubagentsSettings(read, {
		...read.data,
		[ORCHESTRATOR_DEFAULT_KEY]: enabled,
	}) satisfies OrchestratorConfigWriteResult;
}
