import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { parseTimeoutWarnThreshold, timeoutWarningOff } from "../launch-contract/child-launch-env.ts";
import { MIN_VERIFIER_CANDIDATES } from "./verifier-candidates.ts";
import { normalizeVerifierModelRef } from "./verifier-model-ref.ts";
import { getAgentConfigDir, projectAgentsDir, trustedProjectAgentsDir } from "./config-dir.ts";
import { commaSeparated, type Frontmatter, readFrontmatter, withFrontmatterField } from "./frontmatter.ts";
import {
	assertAgentNameIsNotSelectorKeyword,
	assertMessageRuleAgentsKnown,
	readMessageRuleFields,
} from "./message-rule-fields.ts";
import type { MessageRule } from "./message-rule-syntax.ts";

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

type AgentSource = "project" | "global";

export interface ResolvedAgentDefinition extends AgentDefaults {
	name: string;
	description?: string;
	source: AgentSource;
	path: string;
	spawning: true | string[] | false;
	visibleTo: string[];
}

function oneOf<T extends string>(allowed: readonly T[]) {
	return (raw: string) => allowed.find((value) => value === raw);
}

function trueOrFalse(raw: string) {
	return raw === "true" || raw === "false" ? raw === "true" : undefined;
}

function integerFrom(minimum: number) {
	return (raw: string) => {
		const value = Number(raw);

		return /^\d+$/.test(raw) && Number.isSafeInteger(value) && value >= minimum ? value : undefined;
	};
}

function fieldReaders(frontmatter: Frontmatter, path: string) {
	const { value, has } = frontmatter;

	function lenient<T>(key: string, parse: (raw: string) => T | undefined) {
		const raw = value(key);

		return raw === undefined ? undefined : parse(raw);
	}

	function strict<T>(key: string, parse: (raw: string) => T | undefined, expected: string) {
		if (!has(key)) return undefined;
		const raw = value(key) ?? "";
		const parsed = parse(raw);

		if (parsed === undefined) throw new Error(`${key} must be ${expected} (got ${JSON.stringify(raw)}) in ${path}.`);

		return parsed;
	}

	return {
		lenient,
		strict,
		lenientFlag: (key: string) => lenient(key, (raw) => raw === "true"),
		strictFlag: (key: string) => strict(key, trueOrFalse, '"true" or "false"'),
		positiveInteger: (key: string) => {
			if (!has(key)) return undefined;
			const parsed = integerFrom(1)(value(key) ?? "");

			if (parsed === undefined) throw new Error(`${key} must be a positive safe integer greater than 0 in ${path}.`);

			return parsed;
		},
	};
}

function withoutQuotes(raw: string) {
	const quote = raw[0];

	return raw.length > 1 && (quote === '"' || quote === "'") && raw.at(-1) === quote ? raw.slice(1, -1) : raw;
}

function normalizedVerifierModel(raw: string, path: string) {
	try {
		return normalizeVerifierModelRef(raw).normalizedRef;
	} catch (error) {
		const message = error instanceof Error ? error.message : String(error);
		throw new Error(`llm-as-a-verifier-model: ${message} in ${path}.`, { cause: error });
	}
}

const RESERVED_SPAWNING_NAMES = new Set(["root", "all", "true", "false"]);

function parseSpawning(raw: string | undefined, path: string) {
	if (raw === undefined || raw === "false") return false;

	if (raw === "true") return true;
	const names = commaSeparated(raw);
	const reserved = names.find((name) => RESERVED_SPAWNING_NAMES.has(name));

	if (reserved !== undefined) {
		throw new Error(
			`Invalid spawning value: reserved agent name "${reserved}" cannot appear in a spawning list in ${path}.`,
		);
	}

	return names;
}

function parseVisibleTo(raw: string | undefined, path: string) {
	if (raw === undefined) return ["all"];
	const names = commaSeparated(raw);

	if (names.includes("all") && names.length > 1) {
		throw new Error(`visible-to cannot mix "all" with other agent names in ${path}.`);
	}

	return names;
}

interface DefinitionFile {
	name: string;
	source: AgentSource;
	path: string;
	cwdBase: string;
}

function parseAgentDefinition(file: DefinitionFile, frontmatter: Frontmatter) {
	const { path } = file;
	const { value, block } = frontmatter;
	const { lenient, strict, lenientFlag, strictFlag, positiveInteger } = fieldReaders(frontmatter, path);
	assertAgentNameIsNotSelectorKeyword(file.name, path);

	return {
		...file,
		...readMessageRuleFields(frontmatter.fields, path),
		body: frontmatter.body || undefined,
		description: lenient("description", withoutQuotes),
		enabled: lenient("enabled", (raw) => raw !== "false"),

		llmAsVerifier: strictFlag("llm-as-a-verifier"),
		llmAsVerifierCandidates: strict(
			"llm-as-a-verifier-candidates",
			integerFrom(MIN_VERIFIER_CANDIDATES),
			`an integer >= ${MIN_VERIFIER_CANDIDATES}`,
		),
		llmAsVerifierModel: strict(
			"llm-as-a-verifier-model",
			(raw) => (raw ? normalizedVerifierModel(raw, path) : undefined),
			"a verifier profile name or provider/model[:thinking]",
		),
		llmAsVerifierCriteria: strict(
			"llm-as-a-verifier-criteria",
			(raw) => raw || undefined,
			"a built-in name (generic, code-change, research) or a path",
		),

		spawning: parseSpawning(value("spawning"), path),
		spawnDepth: positiveInteger("spawn-depth"),
		spawnWidth: positiveInteger("spawn-width"),
		timeout: positiveInteger("timeout"),
		idleTimeout: positiveInteger("idle-timeout"),
		idleAlert: strict(
			"idle-alert",
			(raw) => (raw === "off" ? 0 : integerFrom(1)(raw)),
			'a positive safe integer or "off"',
		),
		replyDeadline: positiveInteger("reply-deadline"),
		onTimeout: strict("on-timeout", oneOf(["report", "block-resume"]), '"report" or "block-resume"'),
		timeoutWarnThreshold: strict(
			"timeout-warn-threshold",
			(raw) => (timeoutWarningOff(raw) || parseTimeoutWarnThreshold(raw) !== null ? raw : undefined),
			'"true", "false" or a percentage from 1% to 99%',
		),
		visibleTo: parseVisibleTo(value("visible-to"), path),
		worktree: strictFlag("worktree"),

		mode: lenient("mode", oneOf(["background", "interactive"])),
		sessionMode: lenient("session-mode", oneOf(["standalone", "lineage-only", "fork"])),
		systemPromptMode: lenient("system-prompt", oneOf(["append", "replace"])),
		parentClosePolicy: lenient("parent-close-policy", oneOf(["terminate", "continue"])),
		taskExpansion: lenient("task-expansion", oneOf(["shell"])),
		allowModelOverride: lenientFlag("allow-model-override"),
		async: lenientFlag("async"),
		autoExit: lenientFlag("auto-exit"),
		inheritAppendSystem: lenientFlag("inherit-append-system") ?? false,
		noContextFiles: lenientFlag("no-context-files"),
		noSession: lenientFlag("no-session"),
		reportContextUsage: lenientFlag("report-context-usage"),
		trustProject: lenientFlag("trust-project"),

		allowedModels: value("allowed-models"),
		contextWarnStep: value("context-warn-step"),
		contextWarnThreshold: value("context-warn-threshold"),
		cwd: value("cwd"),
		denyEnv: block("deny-env"),
		denyTools: value("deny-tools"),
		env: block("env"),
		extensions: value("extensions"),
		flags: value("flags"),
		injectSkills: value("inject-skills"),
		model: value("model"),
		skills: value("skills"),
		thinking: value("thinking"),
		tools: value("tools"),
	} satisfies ResolvedAgentDefinition;
}

function readDefinitionFile(path: string) {
	try {
		return readFileSync(path, "utf8");
	} catch (error) {
		// WARNING: Node's error names the file when an open fails, but not when a read fails (a folder called worker.md).
		if (!(error instanceof Error) || error.message.includes(path)) throw error;

		throw new Error(`${error.message} in ${path}.`, { cause: error });
	}
}

function markdownFiles(dir: string) {
	return existsSync(dir) ? readdirSync(dir).flatMap((entry) => (entry.endsWith(".md") ? [join(dir, entry)] : [])) : [];
}

function isDisabled(frontmatter: Frontmatter) {
	return frontmatter.value("enabled") === "false";
}

function isEnabledDefinitionFile(path: string) {
	const frontmatter = readFrontmatter(readFileSync(path, "utf8"));

	return frontmatter !== undefined && !isDisabled(frontmatter);
}

// WARNING: presence only, before project trust is known: never validate (a partial catalog) and never read a project file.
export function hasAgentDefinitionFiles(baseCwd: string) {
	return (
		markdownFiles(join(getAgentConfigDir(), "agents")).some(isEnabledDefinitionFile) ||
		markdownFiles(projectAgentsDir(baseCwd)).length > 0
	);
}

export interface AgentCatalogOptions {
	trustedProjectCwd: string | null;
	includeDisabled?: boolean;
}

function definitionFolders(baseCwd: string, trustedProjectCwd: string | null) {
	const configDir = getAgentConfigDir();
	const projectDir = trustedProjectAgentsDir(baseCwd, trustedProjectCwd);

	return [
		{ dir: join(configDir, "agents"), source: "global" as const, cwdBase: configDir },
		...(projectDir ? [{ dir: projectDir, source: "project" as const, cwdBase: baseCwd }] : []),
	];
}

export function getEffectiveAgentDefinitions(baseCwd: string, options: AgentCatalogOptions) {
	const agents = new Map<string, ResolvedAgentDefinition>();
	const knownNames = new Set<string>();

	for (const { dir, source, cwdBase } of definitionFolders(baseCwd, options.trustedProjectCwd)) {
		for (const path of markdownFiles(dir).toSorted((a, b) => a.localeCompare(b))) {
			const frontmatter = readFrontmatter(readDefinitionFile(path));

			if (!frontmatter) continue;
			const name = frontmatter.value("name") ?? basename(path, ".md");
			knownNames.add(name);

			if (isDisabled(frontmatter) && !options.includeDisabled) continue;
			agents.set(name, parseAgentDefinition({ name, source, path, cwdBase }, frontmatter));
		}
	}

	for (const definition of agents.values()) assertMessageRuleAgentsKnown(definition, knownNames);

	return [...agents.values()].toSorted((a, b) => a.name.localeCompare(b.name));
}

export function setAgentEnabled(agentPath: string, enabled: boolean) {
	const content = withFrontmatterField(readFileSync(agentPath, "utf8"), "enabled", String(enabled));

	if (content === undefined) throw new Error(`No frontmatter block in ${agentPath}.`);
	writeFileSync(agentPath, content);
}

export function loadAgentDefaults(agentName: string, baseCwd: string, trustedProjectCwd: string | null) {
	return getEffectiveAgentDefinitions(baseCwd, { trustedProjectCwd }).find((agent) => agent.name === agentName) ?? null;
}
