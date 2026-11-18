import { randomUUID } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { getAgentDir } from "@earendil-works/pi-coding-agent";
import { isJsonObject, type JsonObject, parseJson, readJsonBoolean } from "../session/session-json.ts";

const ORCHESTRATOR_CONFIG_FILE_NAME = "pi-subagents.json";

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

function getOrchestratorConfigPath(agentDir = getAgentDir()) {
	return join(agentDir, ORCHESTRATOR_CONFIG_FILE_NAME);
}

function formatError(cause: unknown) {
	return cause instanceof Error ? cause.message : String(cause);
}

function loadConfigFile(agentDir = getAgentDir()) {
	const path = getOrchestratorConfigPath(agentDir);

	try {
		if (!existsSync(path)) {
			return {
				path,
				data: {},
				config: { path, savedDefault: false, source: "missing" },
			} satisfies LoadedConfigFile;
		}

		const parsed = parseJson(readFileSync(path, "utf8"));

		if (!isJsonObject(parsed)) {
			throw new Error("expected a JSON object");
		}

		const rawDefault = parsed[ORCHESTRATOR_DEFAULT_KEY];
		const savedDefault = readJsonBoolean(rawDefault);

		if (rawDefault !== undefined && savedDefault === undefined) {
			throw new Error(`${ORCHESTRATOR_DEFAULT_KEY} must be a boolean`);
		}

		return {
			path,
			data: parsed,
			config: {
				path,
				savedDefault: savedDefault ?? false,
				source: savedDefault === undefined ? "missing" : "saved",
			},
		} satisfies LoadedConfigFile;
	} catch (error) {
		const message = `Could not read ${path}: ${formatError(error)}`;

		return {
			path,
			data: {},
			config: { path, savedDefault: false, source: "error", error: message },
		} satisfies LoadedConfigFile;
	}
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

	const next = { ...loaded.data, [ORCHESTRATOR_DEFAULT_KEY]: enabled };

	const temporaryPath = join(agentDir, `.${basename(loaded.path)}.${process.pid}.${randomUUID()}.tmp`);

	try {
		mkdirSync(agentDir, { recursive: true });
		writeFileSync(temporaryPath, `${JSON.stringify(next, null, 2)}\n`, {
			encoding: "utf8",
			mode: 0o600,
			flag: "wx",
		});
		chmodSync(temporaryPath, 0o600);
		renameSync(temporaryPath, loaded.path);

		return { ok: true, path: loaded.path } satisfies OrchestratorConfigWriteResult;
	} catch (error) {
		const message = `Could not write ${loaded.path}: ${formatError(error)}`;

		try {
			unlinkSync(temporaryPath);
		} catch {}

		return { ok: false, path: loaded.path, error: message } satisfies OrchestratorConfigWriteResult;
	}
}
