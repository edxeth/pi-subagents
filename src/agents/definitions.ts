import { existsSync, readdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { basename, join, resolve } from "node:path";
import { normalizeVerifierModelRef } from "../vf/model-ref.ts";
import { getAgentConfigDir } from "./config-dir.ts";
import {
	assertAgentNameIsNotSelectorKeyword,
	assertMessageRuleAgentsKnown,
	readMessageRuleFields,
} from "./message-rule-fields.ts";
import type { MessageRule } from "./message-rule-syntax.ts";

export { getAgentConfigDir } from "./config-dir.ts";

export interface AgentDefaults {
	enabled?: boolean;
	model?: string;
	allowedModels?: string;
	allowModelOverride?: boolean;
	tools?: string;
	skills?: string;
	injectSkills?: string;
	extensions?: string;
	thinking?: string;
	denyTools?: string;
	spawning?: true | string[] | false;
	spawnDepth?: number;
	spawnWidth?: number;
	visibleTo?: string[];
	autoExit?: boolean;
	systemPromptMode?: "append" | "replace";
	cwd?: string;
	cwdBase?: string;
	path?: string;
	body?: string;
	mode?: "interactive" | "background";
	sessionMode?: "standalone" | "lineage-only" | "fork";
	async?: boolean;
	noContextFiles?: boolean;
	inheritAppendSystem?: boolean;
	noSession?: boolean;
	trustProject?: boolean;
	taskExpansion?: "shell";
	timeout?: number;
	idleTimeout?: number;
	idleAlert?: number;
	replyDeadline?: number;
	timeoutWarnThreshold?: string;
	onTimeout?: "report" | "block-resume";
	llmAsVerifier?: boolean;
	llmAsVerifierCandidates?: number;
	llmAsVerifierModel?: string | null;
	llmAsVerifierCriteria?: string;
	worktree?: boolean;
	contextWarnThreshold?: string;
	contextWarnStep?: string;
	reportContextUsage?: boolean;

	flags?: string;
	env?: string;
	denyEnv?: string;
	parentClosePolicy?: "terminate" | "continue";
	messageTo?: MessageRule;
	messageFrom?: MessageRule;
}

export interface ResolvedAgentDefinition extends AgentDefaults {
	name: string;
	description?: string;
	source: "project" | "global";
	path: string;
}

function oneOf<T extends string>(raw: string | undefined, allowed: readonly T[]) {
	return allowed.find((value) => value === raw);
}

function parseDescription(raw: string | undefined) {
	if (raw === undefined || raw.length < 2) return raw;
	const quote = raw[0];

	return (quote === '"' || quote === "'") && raw.at(-1) === quote ? raw.slice(1, -1) : raw;
}

function parseOptionalBoolean(raw: string | undefined) {
	if (raw === undefined) return undefined;

	return raw === "true";
}

function parseWorktree(raw: string | undefined, present: boolean, path: string) {
	if (!present) return undefined;

	if (raw === "true" || raw === "false") return raw === "true";
	throw new Error(`worktree must be "true" or "false" (got ${JSON.stringify(raw ?? "")}) in ${path}.`);
}

function setOptionalField<T, K extends keyof T>(target: T, key: K, value: T[K] | undefined) {
	if (value !== undefined) target[key] = value;
}

function parseAgentDefinition(
	path: string,
	source: "project" | "global",
	cwdBase: string,
	knownNames: Set<string>,
	includeDisabled = false,
) {
	const content = readFileSync(path, "utf8");
	const match = content.match(/^---\n([\s\S]*?)\n---/);

	if (!match) return null;
	const frontmatter = match[1];

	const get = (key: string) => {
		const m = frontmatter.match(new RegExp(`^${key}:[ \\t]*(.+)$`, "m"));

		return m ? m[1].trim() : undefined;
	};

	const hasKey = (key: string) => new RegExp(`^${key}:`, "m").test(frontmatter);

	const getBlock = (key: string) => {
		const inline = get(key);

		if (inline !== "|") return inline;
		const lines = frontmatter.split(/\r?\n/);
		const start = lines.findIndex((line) => line.match(new RegExp(`^${key}:\\s*\\|\\s*$`)));

		if (start === -1) return inline;
		const block: string[] = [];

		for (let i = start + 1; i < lines.length; i++) {
			const line = lines[i];

			if (line.trim() && !line.match(/^[ \t]/)) break;
			block.push(line.replace(/^[ \t]{1,2}/, ""));
		}

		return block.join("\n").trim();
	};

	const name = get("name") ?? basename(path, ".md");
	knownNames.add(name);
	const enabledRaw = get("enabled");

	if (enabledRaw === "false" && !includeDisabled) return null;
	assertAgentNameIsNotSelectorKeyword(name, path);
	const messageRules = readMessageRuleFields(frontmatter, path);
	const spawningRaw = get("spawning");
	const autoExitRaw = get("auto-exit");
	const allowModelOverrideRaw = get("allow-model-override");
	const modeRaw = get("mode");
	const sessionModeRaw = get("session-mode");
	const asyncRaw = get("async");
	const noContextFilesRaw = get("no-context-files");
	const inheritAppendSystemRaw = get("inherit-append-system");
	const noSessionRaw = get("no-session");
	const trustProjectRaw = get("trust-project");
	const taskExpansionRaw = get("task-expansion");
	const timeoutRaw = get("timeout");
	const idleTimeoutRaw = get("idle-timeout");
	const timeoutWarnThresholdRaw = get("timeout-warn-threshold");
	const onTimeoutRaw = get("on-timeout");
	const contextWarnThresholdRaw = get("context-warn-threshold");
	const contextWarnStepRaw = get("context-warn-step");
	const reportContextUsageRaw = get("report-context-usage");
	const llmAsVerifier = parseLlmAsVerifier(get("llm-as-a-verifier"), hasKey("llm-as-a-verifier"), path);

	const llmAsVerifierCandidates = parseLlmAsVerifierCandidates(
		get("llm-as-a-verifier-candidates"),
		hasKey("llm-as-a-verifier-candidates"),
		path,
	);

	const llmAsVerifierModel = parseLlmAsVerifierModel(
		get("llm-as-a-verifier-model"),
		hasKey("llm-as-a-verifier-model"),
		path,
	);

	const llmAsVerifierCriteria = parseLlmAsVerifierCriteria(
		get("llm-as-a-verifier-criteria"),
		hasKey("llm-as-a-verifier-criteria"),
		path,
	);

	const spawnDepthRaw = get("spawn-depth");
	const spawnWidthRaw = get("spawn-width");

	const systemPromptRaw = get("system-prompt");
	const extensionsRaw = get("extensions");
	const injectSkillsRaw = get("inject-skills");
	const flagsRaw = get("flags");
	const parentClosePolicyRaw = get("parent-close-policy");
	const body = content.replace(/^---\n[\s\S]*?\n---\n*/, "").trim();
	const spawning = parseSpawning(spawningRaw);
	const spawnDepth = parsePositiveInteger("spawn-depth", spawnDepthRaw, hasKey("spawn-depth"));
	const spawnWidth = parsePositiveInteger("spawn-width", spawnWidthRaw, hasKey("spawn-width"));
	const timeout = parsePositiveInteger("timeout", timeoutRaw, hasKey("timeout"));
	const idleTimeout = parsePositiveInteger("idle-timeout", idleTimeoutRaw, hasKey("idle-timeout"));
	const idleAlert = parseIdleAlert(get("idle-alert"), hasKey("idle-alert"));
	const replyDeadline = parsePositiveInteger("reply-deadline", get("reply-deadline"), hasKey("reply-deadline"));
	const onTimeout = parseOnTimeout(onTimeoutRaw, hasKey("on-timeout"), path);
	const visibleTo = parseVisibleTo(get("visible-to"));

	const definition: ResolvedAgentDefinition = {
		name,
		description: parseDescription(get("description")),
		source,
		path,
		enabled: enabledRaw === undefined ? undefined : enabledRaw !== "false",
		model: get("model"),
		allowedModels: get("allowed-models"),
		allowModelOverride: parseOptionalBoolean(allowModelOverrideRaw),
		tools: get("tools"),
		skills: get("skills"),
		injectSkills: injectSkillsRaw,
		extensions: extensionsRaw,
		thinking: get("thinking"),
		denyTools: get("deny-tools"),
		spawning,
		visibleTo,
		autoExit: parseOptionalBoolean(autoExitRaw),
		systemPromptMode: oneOf(systemPromptRaw, ["append", "replace"]),
		cwd: get("cwd"),
		cwdBase,
		body: body || undefined,
		sessionMode: oneOf(sessionModeRaw, ["standalone", "lineage-only", "fork"]),
		async: parseOptionalBoolean(asyncRaw),
		noContextFiles: parseOptionalBoolean(noContextFilesRaw),
		inheritAppendSystem: inheritAppendSystemRaw === "true",
		noSession: parseOptionalBoolean(noSessionRaw),
		trustProject: parseOptionalBoolean(trustProjectRaw),
		mode: oneOf(modeRaw, ["background", "interactive"]),
		taskExpansion: oneOf(taskExpansionRaw, ["shell"]),
		timeoutWarnThreshold: timeoutWarnThresholdRaw,
		onTimeout,
		llmAsVerifier,
		contextWarnThreshold: contextWarnThresholdRaw,
		contextWarnStep: contextWarnStepRaw,
		reportContextUsage: parseOptionalBoolean(reportContextUsageRaw),

		flags: flagsRaw,
		env: getBlock("env"),
		denyEnv: getBlock("deny-env"),
		parentClosePolicy: oneOf(parentClosePolicyRaw, ["terminate", "continue"]),
	};

	setOptionalField(definition, "spawnDepth", spawnDepth);
	setOptionalField(definition, "spawnWidth", spawnWidth);
	setOptionalField(definition, "timeout", timeout);
	setOptionalField(definition, "idleTimeout", idleTimeout);
	setOptionalField(definition, "idleAlert", idleAlert);
	setOptionalField(definition, "replyDeadline", replyDeadline);
	setOptionalField(definition, "llmAsVerifierCandidates", llmAsVerifierCandidates);
	setOptionalField(definition, "llmAsVerifierModel", llmAsVerifierModel);
	setOptionalField(definition, "llmAsVerifierCriteria", llmAsVerifierCriteria);
	setOptionalField(definition, "worktree", parseWorktree(get("worktree"), hasKey("worktree"), path));
	setOptionalField(definition, "messageTo", messageRules.messageTo);
	setOptionalField(definition, "messageFrom", messageRules.messageFrom);

	return definition;
}

const RESERVED_SPAWNING_NAMES = new Set(["root", "all", "true", "false"]);

function parseCommaSeparated(value: string) {
	return value
		.split(",")
		.map((token) => token.trim())
		.filter(Boolean);
}

function parseSpawning(raw: string | undefined) {
	if (raw === undefined || raw === "false") return false;

	if (raw === "true") return true;
	const names = parseCommaSeparated(raw);

	for (const name of names) {
		if (RESERVED_SPAWNING_NAMES.has(name)) {
			throw new Error(`Invalid spawning value: reserved agent name "${name}" cannot appear in a spawning list.`);
		}
	}

	return names;
}

function parsePositiveInteger(key: string, raw: string | undefined, present: boolean) {
	if (!present) return undefined;

	if (raw === undefined || !/^\d+$/.test(raw) || !Number.isSafeInteger(Number(raw)) || Number(raw) <= 0) {
		throw new Error(`${key} must be a positive safe integer greater than 0.`);
	}

	return Number(raw);
}

function parseIdleAlert(raw: string | undefined, present: boolean) {
	if (!present) return undefined;

	if (raw === "off") return 0;

	if (raw === undefined || !/^\d+$/.test(raw) || !Number.isSafeInteger(Number(raw)) || Number(raw) <= 0) {
		throw new Error(`idle-alert must be a positive safe integer or "off" (got ${JSON.stringify(raw ?? "")}).`);
	}

	return Number(raw);
}

function parseOnTimeout(raw: string | undefined, present: boolean, path: string) {
	if (!present) return undefined;

	if (raw === "report" || raw === "block-resume") return raw;
	throw new Error(`on-timeout must be "report" or "block-resume" (got ${JSON.stringify(raw ?? "")}) in ${path}.`);
}

function parseLlmAsVerifier(raw: string | undefined, present: boolean, path: string) {
	if (!present) return undefined;

	if (raw === "true" || raw === "false") return raw === "true";
	throw new Error(`llm-as-a-verifier must be "true" or "false" (got ${JSON.stringify(raw ?? "")}) in ${path}.`);
}

function parseLlmAsVerifierCandidates(raw: string | undefined, present: boolean, path: string) {
	if (!present) return undefined;
	const message = `llm-as-a-verifier-candidates must be an integer >= 2 (got ${JSON.stringify(raw ?? "")}) in ${path}.`;

	if (raw === undefined || !/^\d+$/.test(raw) || !Number.isSafeInteger(Number(raw)) || Number(raw) < 2) {
		throw new Error(message);
	}

	return Number(raw);
}

function parseLlmAsVerifierModel(raw: string | undefined, present: boolean, path: string) {
	if (!present) return undefined;

	if (raw === undefined || !raw.trim()) {
		throw new Error(
			`llm-as-a-verifier-model must be a verifier profile name or provider/model[:thinking] (got ${JSON.stringify(raw ?? "")}) in ${path}.`,
		);
	}

	try {
		return normalizeVerifierModelRef(raw).normalizedRef;
	} catch (error) {
		const message = error instanceof Error ? error.message : String(error);
		throw new Error(`llm-as-a-verifier-model: ${message} in ${path}.`, { cause: error });
	}
}

function parseLlmAsVerifierCriteria(raw: string | undefined, present: boolean, path: string) {
	if (!present) return undefined;

	if (raw === undefined || !raw.trim()) {
		throw new Error(
			`llm-as-a-verifier-criteria must be a built-in name (generic, code-change, research) or a path (got ${JSON.stringify(raw ?? "")}) in ${path}.`,
		);
	}

	return raw.trim();
}

function parseVisibleTo(raw: string | undefined) {
	if (raw === undefined) return ["all"];
	const names = parseCommaSeparated(raw);

	if (names.includes("all") && names.length > 1) {
		throw new Error('visible-to cannot mix "all" with other agent names.');
	}

	return names;
}

export type ResolveAgentCwd = (cwdHint: string | null, baseCwd: string) => string;

function parseNamedAgentDefinition(...args: Parameters<typeof parseAgentDefinition>) {
	try {
		return parseAgentDefinition(...args);
	} catch (error) {
		const path = args[0];

		if (!(error instanceof Error) || error.message.includes(path)) throw error;

		throw new Error(`${error.message.replace(/\.$/, "")} in ${path}.`, { cause: error });
	}
}

function canonicalDir(path: string) {
	try {
		return realpathSync(path);
	} catch {
		return resolve(path);
	}
}

export function trustedProjectAgentsDir(baseCwd: string, trustedProjectCwd: string | null, ...subdirs: string[]) {
	if (trustedProjectCwd === null || canonicalDir(baseCwd) !== canonicalDir(trustedProjectCwd)) return null;

	return join(baseCwd, ".pi", "agents", ...subdirs);
}

function isEnabledDefinitionFile(path: string) {
	const frontmatter = readFileSync(path, "utf8").match(/^---\n([\s\S]*?)\n---/)?.[1];

	return frontmatter !== undefined && frontmatter.match(/^enabled:[ \t]*(.+)$/m)?.[1].trim() !== "false";
}

function markdownEntries(dir: string) {
	return existsSync(dir) ? readdirSync(dir).filter((entry) => entry.endsWith(".md")) : [];
}

// WARNING: presence only, before project trust is known: never validate (a partial catalog) and never read a project file.
export function hasAgentDefinitionFiles(baseCwd: string) {
	const globalDir = join(getAgentConfigDir(), "agents");

	return (
		markdownEntries(globalDir).some((entry) => isEnabledDefinitionFile(join(globalDir, entry))) ||
		markdownEntries(join(baseCwd, ".pi", "agents")).length > 0
	);
}

export interface AgentCatalogOptions {
	trustedProjectCwd: string | null;
	includeDisabled?: boolean;
}

export function getEffectiveAgentDefinitions(baseCwd: string, options: AgentCatalogOptions) {
	const configDir = getAgentConfigDir();
	const agents = new Map<string, ResolvedAgentDefinition>();
	const knownNames = new Set<string>();
	const projectDir = trustedProjectAgentsDir(baseCwd, options.trustedProjectCwd);

	const dirs = [
		{
			path: join(configDir, "agents"),
			source: "global" as const,
			cwdBase: configDir,
		},
		...(projectDir ? [{ path: projectDir, source: "project" as const, cwdBase: baseCwd }] : []),
	];

	for (const { path: dir, source, cwdBase } of dirs) {
		if (!existsSync(dir)) continue;

		for (const file of readdirSync(dir)
			.filter((entry) => entry.endsWith(".md"))
			.toSorted((a, b) => a.localeCompare(b))) {
			const definition = parseNamedAgentDefinition(
				join(dir, file),
				source,
				cwdBase,
				knownNames,
				options.includeDisabled === true,
			);

			if (!definition) continue;
			agents.set(definition.name, definition);
		}
	}

	for (const definition of agents.values()) assertMessageRuleAgentsKnown(definition, knownNames);

	return [...agents.values()].toSorted((a, b) => a.name.localeCompare(b.name));
}

export function setAgentEnabled(agentPath: string, enabled: boolean) {
	const content = readFileSync(agentPath, "utf8");
	const match = content.match(/^---\n([\s\S]*?)\n---/);

	if (!match || match.index === undefined) throw new Error(`No frontmatter block in ${agentPath}.`);
	const value = enabled ? "true" : "false";
	const lines = match[1].split("\n");
	const enabledIndex = lines.findIndex((line) => line.startsWith("enabled:"));

	if (enabledIndex === -1) lines.push(`enabled: ${value}`);
	else lines[enabledIndex] = `enabled: ${value}`;
	const block = `---\n${lines.join("\n")}\n---`;
	writeFileSync(agentPath, content.slice(0, match.index) + block + content.slice(match.index + match[0].length));
}

export function loadAgentDefaults(
	agentName: string,
	cwdHint: string | null | undefined,
	baseCwd: string,
	resolveAgentCwd: ResolveAgentCwd,
	trustedProjectCwd: string | null,
) {
	const resolvedBaseCwd = resolveAgentCwd(cwdHint ?? null, baseCwd);

	return (
		getEffectiveAgentDefinitions(resolvedBaseCwd, { trustedProjectCwd }).find((agent) => agent.name === agentName) ??
		null
	);
}
