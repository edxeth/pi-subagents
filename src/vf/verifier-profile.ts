import { readFileSync } from "node:fs";
import { join } from "node:path";
import { Type } from "typebox";
import { Value } from "typebox/value";
import { getAgentConfigDir } from "../agents/config-dir.ts";
import { parseEnvString } from "../launch/process/env.ts";
import { isJsonObject, parseJson, readJsonObject, type JsonValue } from "../session/session-json.ts";
import { findAgentAsset } from "./agent-asset-lookup.ts";
import {
	normalizeVerifierModelRef,
	parseLibraryReasoningEffort,
	type LibraryReasoningEffort,
} from "../agents/verifier-model-ref.ts";
import { GENERIC_DOOR, PROVIDER_DOOR_KEY_VARS } from "./verifier/bridge-contract.ts";

const { baseUrlVar: BASE_URL_VAR, apiKeyVar: API_KEY_VAR } = GENERIC_DOOR;

export class VerifierProfileError extends Error {
	constructor(message: string) {
		super(message);
		this.name = "VerifierProfileError";
	}
}

interface VerifierProfile {
	path: string;
	model: string;
	thinking: LibraryReasoningEffort | null;
	provider: string | null;
	env: Record<string, string>;
}

interface ResolvedVerifierModel {
	model: string;
	thinking: LibraryReasoningEffort | null;
	env: Record<string, string>;
}

interface ParsedFrontmatter {
	keys: string[];
	values: Map<string, string | undefined>;
	envBlock: string | undefined;
}

function parseFrontmatter(content: string) {
	const match = content.match(/^---\n([\s\S]*?)\n---/);

	if (!match) return { keys: [], values: new Map(), envBlock: undefined } satisfies ParsedFrontmatter;
	const lines = match[1].split(/\r?\n/);
	const keys: string[] = [];
	const values = new Map<string, string | undefined>();
	let envBlock: string | undefined;

	for (let index = 0; index < lines.length; index++) {
		const line = lines[index];

		if (!line.trim() || line.trim().startsWith("#")) continue;

		if (/^\s/.test(line)) continue;

		if (/^env:\s*(\|.*)?$/.test(line)) {
			const block: string[] = [];

			for (let next = index + 1; next < lines.length; next++) {
				if (lines[next].startsWith("  ") || lines[next].startsWith("\t")) block.push(lines[next]);
				else break;
			}

			envBlock = block.map((l) => l.replace(/^(\t| )/, "")).join("\n");
			index += block.length;
			continue;
		}

		const split = line.indexOf(":");

		if (split === -1) continue;
		const key = line.slice(0, split).trim();

		if (!key) continue;

		if (keys.includes(key)) continue;
		keys.push(key);
		values.set(key, line.slice(split + 1).trim() || undefined);
	}

	return { keys, values, envBlock } satisfies ParsedFrontmatter;
}

const ALLOWED_PROFILE_KEYS = new Set(["model", "thinking", "env"]);

function parseProfileThinking(path: string, thinkingRaw: string | undefined) {
	if (!thinkingRaw) return null;

	const thinking = parseLibraryReasoningEffort(thinkingRaw);

	if (!thinking) {
		throw new VerifierProfileError(
			`verifier profile ${path}: thinking must be one of off, low, high, max (got ${JSON.stringify(thinkingRaw)}).`,
		);
	}

	return thinking;
}

interface NormalizedProfileModel {
	provider: string | null;
	model: string;
	thinking: LibraryReasoningEffort | null;
}

function normalizeProfileModel(path: string, modelRaw: string, thinking: LibraryReasoningEffort | null) {
	if (!modelRaw.includes("/")) return { provider: null, model: modelRaw, thinking } satisfies NormalizedProfileModel;

	try {
		const ref = normalizeVerifierModelRef(modelRaw);

		return {
			provider: ref.provider,
			model: ref.modelId,
			thinking: thinking ?? ref.thinking,
		} satisfies NormalizedProfileModel;
	} catch (error) {
		throw new VerifierProfileError(
			`verifier profile ${path}: ${error instanceof Error ? error.message : String(error)}`,
		);
	}
}

export function parseVerifierProfile(content: string, path: string) {
	const { keys, values, envBlock } = parseFrontmatter(content);
	const unknown = keys.filter((key) => !ALLOWED_PROFILE_KEYS.has(key));

	if (unknown.length > 0) {
		throw new VerifierProfileError(
			`verifier profile ${path} has unknown field(s) ${unknown.join(", ")}; allowed: model, thinking, env.`,
		);
	}

	const modelRaw = values.get("model");

	if (!modelRaw) throw new VerifierProfileError(`verifier profile ${path} must set model.`);

	const thinking = parseProfileThinking(path, values.get("thinking"));
	const { provider, model, thinking: mergedThinking } = normalizeProfileModel(path, modelRaw, thinking);
	const env = envBlock ? parseEnvString(envBlock) : {};

	return { path, model, thinking: mergedThinking, provider, env } satisfies VerifierProfile;
}

class VerifierProfileNotFoundError extends VerifierProfileError {
	constructor(message: string) {
		super(message);
		this.name = "VerifierProfileNotFoundError";
	}
}

export function resolveVerifierProfile(name: string, baseCwd: string, trustedProjectCwd: string | null) {
	const { path, tried } = findAgentAsset("verifiers", name, baseCwd, trustedProjectCwd);

	if (path !== undefined) return parseVerifierProfile(readFileSync(path, "utf8"), path);

	throw new VerifierProfileNotFoundError(
		`Verifier profile "${name}" was not found. Looked for ${tried.join(" and ")}. A verifier profile is a model+credentials file with model (required), thinking (optional), and env (optional).`,
	);
}

const DOOR_FAMILIES = [[BASE_URL_VAR, API_KEY_VAR], ...[...PROVIDER_DOOR_KEY_VARS.values()].map((keyVar) => [keyVar])];

function hasProfileDoor(env: Record<string, string>, profilePath: string) {
	const families = DOOR_FAMILIES.filter((family) => family.some((name) => env[name]));

	if (families.length > 1) {
		throw new VerifierProfileError(
			`verifier profile ${profilePath} sets more than one backend door (${families.map((f) => f[0]).join(", ")}); keep exactly one so the choice is unambiguous.`,
		);
	}

	if (env[API_KEY_VAR] && !env[BASE_URL_VAR]) {
		throw new VerifierProfileError(
			`verifier profile ${profilePath} sets ${API_KEY_VAR} without ${BASE_URL_VAR}; a key alone does not name an endpoint.`,
		);
	}

	return families.length === 1;
}

interface PiModelEndpoint {
	baseUrl: string;
	apiKey?: string;
}

const MODEL_ENDPOINT_SCHEMA = Type.Object({ id: Type.String(), baseUrl: Type.String({ minLength: 1 }) });

const NON_EMPTY_STRING_SCHEMA = Type.String({ minLength: 1 });

function readJsonFile(path: string) {
	try {
		const value = parseJson(readFileSync(path, "utf8"));

		return isJsonObject(value) ? value : null;
	} catch {
		return null;
	}
}

function readNonEmptyString(value: JsonValue | undefined) {
	return Value.Check(NON_EMPTY_STRING_SCHEMA, value) ? value : undefined;
}

function literalKey(value: JsonValue | undefined) {
	const key = readNonEmptyString(value);

	return key && !key.startsWith("$") && !key.startsWith("!") ? key : undefined;
}

function findModelEndpoint(models: JsonValue | undefined, modelId: string) {
	if (!Array.isArray(models)) return undefined;

	for (const raw of models) {
		const model = readJsonObject(raw);
		const apiKey = literalKey(model.apiKey);

		if (Value.Check(MODEL_ENDPOINT_SCHEMA, model) && model.id === modelId)
			return { baseUrl: model.baseUrl, apiKey } satisfies PiModelEndpoint | undefined;
	}

	return undefined;
}

function piEndpointFor(provider: string, modelId: string) {
	const configDir = getAgentConfigDir();
	const modelsJson = readJsonFile(join(configDir, "models.json"));
	const providers = readJsonObject(modelsJson?.providers);
	const def = providers[provider];

	if (isJsonObject(def)) {
		const exact = findModelEndpoint(def.models, modelId);

		if (exact)
			return {
				baseUrl: exact.baseUrl,
				apiKey: exact.apiKey ?? literalKey(def.apiKey),
			} satisfies PiModelEndpoint | null;

		const providerUrl = readNonEmptyString(def.baseUrl);

		if (providerUrl) return { baseUrl: providerUrl, apiKey: literalKey(def.apiKey) } satisfies PiModelEndpoint | null;
	}

	const store = readJsonFile(join(configDir, "models-store.json"));
	const entry = findModelEndpoint(readJsonObject(store?.[provider]).models, modelId);

	if (entry) return { baseUrl: entry.baseUrl } satisfies PiModelEndpoint | null;

	return null;
}

function authStoreKey(providerName: string) {
	const auth = readJsonFile(join(getAgentConfigDir(), "auth.json"));

	return readNonEmptyString(readJsonObject(auth?.[providerName]).key) ?? "";
}

function genericDoor(baseUrl: string, apiKey: string | undefined) {
	const entries: Array<[string, string]> = [[BASE_URL_VAR, baseUrl]];

	if (apiKey) entries.push([API_KEY_VAR, apiKey]);

	return Object.fromEntries(entries);
}

function selectDoor(provider: string | null, modelId: string, profileEnv: Record<string, string>, profilePath: string) {
	if (hasProfileDoor(profileEnv, profilePath)) return {};

	if (!provider) {
		throw new VerifierProfileError(
			`verifier profile ${profilePath} names the model without a provider; write model: provider/${modelId}, or give the profile an env block with ${BASE_URL_VAR} (and key if the endpoint needs one).`,
		);
	}

	const keyVar = PROVIDER_DOOR_KEY_VARS.get(provider);
	const exportedKey = keyVar === undefined ? undefined : process.env[keyVar];
	const endpoint = piEndpointFor(provider, modelId);

	if (endpoint) return genericDoor(endpoint.baseUrl, exportedKey ?? endpoint.apiKey ?? authStoreKey(provider));

	if (keyVar !== undefined && exportedKey) return { [keyVar]: exportedKey };

	const exportedUrl = process.env[BASE_URL_VAR];

	if (keyVar === undefined && exportedUrl) return genericDoor(exportedUrl, process.env[API_KEY_VAR]);

	const wanted = keyVar ?? `${BASE_URL_VAR} (and ${API_KEY_VAR} if the endpoint needs one)`;

	throw new VerifierProfileError(
		`verifier model "${modelId}" (provider "${provider}") has no usable endpoint: pi's models.json and models-store.json have no entry for it and ${wanted} is not set. ` +
			`Add the provider to pi (/login or models.json), export ${keyVar ?? BASE_URL_VAR}, or give ${profilePath} an env block with ${BASE_URL_VAR}.`,
	);
}

function resolveConfiguredProfile(name: string | undefined, baseCwd: string, trustedProjectCwd: string | null) {
	try {
		return resolveVerifierProfile(name ?? "default", baseCwd, trustedProjectCwd);
	} catch (error) {
		if (!name && error instanceof VerifierProfileNotFoundError) {
			throw new VerifierProfileError("the verifier model is not configured for this agent — a user setup decision.");
		}

		throw error;
	}
}

export function resolveVerifierModel(options: {
	override?: string | undefined;
	baseCwd: string;
	trustedProjectCwd: string | null;
}) {
	const override = options.override?.trim();

	if (override?.includes("/")) {
		const { provider, modelId, thinking } = normalizeVerifierModelRef(override);

		return {
			model: modelId,
			thinking,
			env: selectDoor(provider, modelId, {}, "the agent file"),
		} satisfies ResolvedVerifierModel;
	}

	const { provider, model, thinking, env, path } = resolveConfiguredProfile(
		override,
		options.baseCwd,
		options.trustedProjectCwd,
	);

	return {
		model,
		thinking,
		env: { ...selectDoor(provider, model, env, path), ...env },
	} satisfies ResolvedVerifierModel;
}
