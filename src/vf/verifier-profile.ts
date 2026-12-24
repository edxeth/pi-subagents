import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { parseEnvString } from "../launch/process/env.ts";
import { getAgentConfigDir, trustedProjectAgentsDir } from "../agents/definitions.ts";
import { Type } from "typebox";
import { Value } from "typebox/value";
import { isJsonObject, parseJson, readJsonObject, type JsonValue } from "../session/session-json.ts";
import { normalizeVerifierModelRef, parseLibraryReasoningEffort } from "./model-ref.ts";
import type { LibraryReasoningEffort } from "./model-ref.ts";

export { normalizeVerifierModelRef } from "./model-ref.ts";

export type VerifierProfileSource = "project" | "global";

export class VerifierProfileError extends Error {
	constructor(message: string) {
		super(message);
		this.name = "VerifierProfileError";
	}
}

interface VerifierProfile {
	name: string;
	source: VerifierProfileSource;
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

function getVerifierProfileDirs(baseCwd: string, trustedProjectCwd: string | null) {
	return {
		project: trustedProjectAgentsDir(baseCwd, trustedProjectCwd, "verifiers"),
		global: join(getAgentConfigDir(), "agents", "verifiers"),
	};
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

	const thinking = parseLibraryReasoningEffort(thinkingRaw) ?? null;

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

export function parseVerifierProfileSource(name: string, content: string, source: VerifierProfileSource, path: string) {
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

	return { name, source, path, model, thinking: mergedThinking, provider, env } satisfies VerifierProfile;
}

class VerifierProfileNotFoundError extends VerifierProfileError {
	constructor(message: string) {
		super(message);
		this.name = "VerifierProfileNotFoundError";
	}
}

export function resolveVerifierProfile(name: string, baseCwd: string, trustedProjectCwd: string | null) {
	const dirs = getVerifierProfileDirs(baseCwd, trustedProjectCwd);
	const file = `${name}.md`;
	const projectPath = dirs.project === null ? null : join(dirs.project, file);

	if (projectPath !== null && existsSync(projectPath)) {
		return parseVerifierProfileSource(name, readFileSync(projectPath, "utf8"), "project", projectPath);
	}

	const globalPath = join(dirs.global, file);

	if (existsSync(globalPath)) {
		return parseVerifierProfileSource(name, readFileSync(globalPath, "utf8"), "global", globalPath);
	}

	throw new VerifierProfileNotFoundError(
		`Verifier profile "${name}" was not found. Looked for ${[projectPath, globalPath].filter((path) => path !== null).join(" and ")}. A verifier profile is a model+credentials file with model (required), thinking (optional), and env (optional).`,
	);
}

const GENERIC_DOOR_VARS = ["OPENAI_BASE_URL", "OPENAI_API_KEY"] as const;

const DOOR_FAMILIES = [GENERIC_DOOR_VARS, ["DEEPSEEK_API_KEY"], ["VERTEX_API_KEY"]] as const;

function assertCompleteProfileDoor(env: Record<string, string>, profilePath: string) {
	const families = DOOR_FAMILIES.filter((family) => family.some((name) => env[name]));

	if (families.length > 1) {
		throw new VerifierProfileError(
			`verifier profile ${profilePath} sets more than one backend door (${families.map((f) => f[0]).join(", ")}); keep exactly one so the choice is unambiguous.`,
		);
	}

	if (env.OPENAI_API_KEY && !env.OPENAI_BASE_URL) {
		throw new VerifierProfileError(
			`verifier profile ${profilePath} sets OPENAI_API_KEY without OPENAI_BASE_URL; a key alone does not name an endpoint.`,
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

interface SelectDoorOptions {
	provider: string | null;
	modelId: string;
	profileEnv: Record<string, string>;
	profilePath: string;
	processEnv: NodeJS.ProcessEnv;
}

function genericDoor(baseUrl: string, apiKey: string | undefined) {
	const entries: Array<[string, string]> = [["OPENAI_BASE_URL", baseUrl]];

	if (apiKey) entries.push(["OPENAI_API_KEY", apiKey]);

	return Object.fromEntries(entries);
}

function orDefault<T>(value: T | undefined, fallback: T | undefined) {
	return value ?? fallback;
}

function specificApiKeyVar(provider: string) {
	return provider === "deepseek" ? "DEEPSEEK_API_KEY" : provider === "gemini" ? "VERTEX_API_KEY" : null;
}

function piDoorSettings(provider: string, modelId: string, specific: string | null, processEnv: NodeJS.ProcessEnv) {
	const ep = piEndpointFor(provider, modelId);

	if (!ep) return undefined;

	const exported = specific ? processEnv[specific] : undefined;
	const key = exported ?? orDefault(ep.apiKey, authStoreKey(provider));

	return genericDoor(ep.baseUrl, key);
}

function envDoorSettings(specific: string | null, processEnv: NodeJS.ProcessEnv) {
	const specificKey = specific ? processEnv[specific] : undefined;

	if (specific && specificKey) return { [specific]: specificKey } satisfies Record<string, string> | undefined;

	if (!specific && processEnv.OPENAI_BASE_URL)
		return genericDoor(processEnv.OPENAI_BASE_URL, processEnv.OPENAI_API_KEY);

	return undefined;
}

function noUsableEndpointError(modelId: string, provider: string, specific: string | null, profilePath: string) {
	const wanted = specific ?? "OPENAI_BASE_URL (and OPENAI_API_KEY if the endpoint needs one)";

	return new VerifierProfileError(
		`verifier model "${modelId}" (provider "${provider}") has no usable endpoint: pi's models.json and models-store.json have no entry for it and ${wanted} is not set. ` +
			`Add the provider to pi (/login or models.json), export ${specific ?? "OPENAI_BASE_URL"}, or give ${profilePath} an env block with OPENAI_BASE_URL.`,
	);
}

function selectDoor(options: SelectDoorOptions) {
	const { provider, modelId, profileEnv, profilePath, processEnv } = options;

	if (assertCompleteProfileDoor(profileEnv, profilePath)) return {};

	if (!provider) {
		throw new VerifierProfileError(
			`verifier profile ${profilePath} names the model without a provider; write model: provider/${modelId}, or give the profile an env block with OPENAI_BASE_URL (and key if the endpoint needs one).`,
		);
	}

	const specific = specificApiKeyVar(provider);
	const piSettings = piDoorSettings(provider, modelId, specific, processEnv);

	if (piSettings) return piSettings;

	const envSettings = envDoorSettings(specific, processEnv);

	if (envSettings) return envSettings;

	throw noUsableEndpointError(modelId, provider, specific, profilePath);
}

export function resolveVerifierModel(options: {
	override?: string | undefined;
	baseCwd: string;
	trustedProjectCwd: string | null;
	env?: NodeJS.ProcessEnv;
}) {
	const override = options.override?.trim();
	const processEnv = options.env ?? process.env;

	if (override && override.includes("/")) {
		const ref = normalizeVerifierModelRef(override);

		return {
			model: ref.modelId,
			thinking: ref.thinking,
			env: selectDoor({
				provider: ref.provider,
				modelId: ref.modelId,
				profileEnv: {},
				profilePath: "the agent file",
				processEnv,
			}),
		} satisfies ResolvedVerifierModel;
	}

	const profileName = override ?? "default";
	let profile: VerifierProfile;

	try {
		profile = resolveVerifierProfile(profileName, options.baseCwd, options.trustedProjectCwd);
	} catch (error) {
		if (!override && error instanceof VerifierProfileNotFoundError) {
			throw new VerifierProfileError("the verifier model is not configured for this agent — a user setup decision.");
		}

		throw error;
	}

	return {
		model: profile.model,
		thinking: profile.thinking,
		env: {
			...selectDoor({
				provider: profile.provider,
				modelId: profile.model,
				profileEnv: profile.env,
				profilePath: profile.path,
				processEnv,
			}),
			...profile.env,
		},
	} satisfies ResolvedVerifierModel;
}
