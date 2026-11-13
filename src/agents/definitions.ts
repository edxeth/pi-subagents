import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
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
	/** Wall-clock seconds a child may run before the parent kills it. */
	timeout?: number;
	/** Seconds a child may go without session growth before the parent kills it. */
	idleTimeout?: number;
	/** `reply-deadline`: seconds a child may wait for its parent's answer to a question (`src/runtime/reply-deadline.ts`). */
	replyDeadline?: number;
	/** Raw `timeout-warn-threshold` value; launch policy validates it. */
	timeoutWarnThreshold?: string;
	/** What the parent allows after a timeout kill. Defaults to `report`. */
	onTimeout?: "report" | "block-resume";
	/**
	 * `llm-as-a-verifier` frontmatter flag. Marks every launch of this
	 * definition as a verified fan-out (ticket 01 owns the boolean only; the
	 * count/model/criteria siblings are parsed below (ticket 10).
	 */
	llmAsVerifier?: boolean;
	/**
	 * `llm-as-a-verifier-candidates`: candidate count for the fan-out
	 * (integer >= 2; default resolved at pre-flight, env/3).
	 */
	llmAsVerifierCandidates?: number;
	/**
	 * `llm-as-a-verifier-model`: verifier override as a canonical
	 * `provider/model[:thinking]` ref; null means the default verifier profile.
	 */
	llmAsVerifierModel?: string | null;
	/**
	 * `llm-as-a-verifier-criteria`: built-in rubric name or path, stored
	 * verbatim; resolved to an absolute file at pre-flight.
	 */
	llmAsVerifierCriteria?: string;
	/** `worktree`: run each child in its own child worktree. Unset means `PI_SUBAGENT_WORKTREE` decides; VF agents ignore it. */
	worktree?: boolean;
	contextWarnThreshold?: string;
	contextWarnStep?: string;
	reportContextUsage?: boolean;

	flags?: string;
	env?: string;
	/** Comma- or newline-separated env names (with `*` globs) excluded from the inherited parent env. */
	denyEnv?: string;
	parentClosePolicy?: "terminate" | "continue";
	/** `message-to`: whom this agent may message; unset means `parent, children`. */
	messageTo?: MessageRule;
	/** `message-from`: who may message this agent; unset means `parent, children`. */
	messageFrom?: MessageRule;
}

export interface ResolvedAgentDefinition extends AgentDefaults {
	name: string;
	description?: string;
	source: "project" | "global";
	path: string;
}

/**
 * Take a frontmatter value only when it is one of the allowed literals.
 *
 * Unrecognized values must resolve to `undefined`, never to a default: a typo
 * like `mode: backgroun` must not silently enable a launch mode.
 */
function oneOf<T extends string>(raw: string | undefined, allowed: readonly T[]): T | undefined {
	return allowed.find((value) => value === raw);
}

/**
 * Resolve the `description` field. One pair of matching surrounding quotes is
 * removed, so a description quoted for YAML highlighting reaches the roster
 * without them. Inner text is kept as written: there is no escape handling.
 */
function parseDescription(raw: string | undefined): string | undefined {
	if (raw === undefined || raw.length < 2) return raw;
	const quote = raw[0];

	return (quote === '"' || quote === "'") && raw.at(-1) === quote ? raw.slice(1, -1) : raw;
}

/** Resolve an optional boolean frontmatter flag; only the literal "true" enables. */
function parseOptionalBoolean(raw: string | undefined): boolean | undefined {
	if (raw === undefined) return undefined;

	return raw === "true";
}

/**
 * Resolve the `worktree` field, rejecting anything but `true`/`false`. It
 * asks for isolation, so a typo fails agent loading instead of silently
 * leaving the choice to `PI_SUBAGENT_WORKTREE`.
 */
function parseWorktree(raw: string | undefined, present: boolean, path: string): boolean | undefined {
	if (!present) return undefined;

	if (raw === "true" || raw === "false") return raw === "true";
	throw new Error(`worktree must be "true" or "false" (got ${JSON.stringify(raw ?? "")}) in ${path}.`);
}

/**
 * Assign an optional field only when a value was decided, so the key stays
 * absent rather than present-with-undefined (serialization and readers rely on absence).
 */
function setOptionalField<T, K extends keyof T>(target: T, key: K, value: T[K] | undefined): void {
	if (value !== undefined) target[key] = value;
}

function parseAgentDefinition(
	path: string,
	source: "project" | "global",
	cwdBase: string,
	knownNames: Set<string>,
	includeDisabled = false,
): ResolvedAgentDefinition | null {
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
	// A malformed budget must never resolve to "unbounded": that turns a typo
	// into the exact runaway the field exists to prevent.
	const timeout = parsePositiveInteger("timeout", timeoutRaw, hasKey("timeout"));
	const idleTimeout = parsePositiveInteger("idle-timeout", idleTimeoutRaw, hasKey("idle-timeout"));
	const replyDeadline = parsePositiveInteger("reply-deadline", get("reply-deadline"), hasKey("reply-deadline"));
	const onTimeout = parseOnTimeout(onTimeoutRaw, hasKey("on-timeout"), path);
	const visibleTo = parseVisibleTo(get("visible-to"));

	const definition: ResolvedAgentDefinition = {
		name,
		description: parseDescription(get("description")),
		source,
		path,
		// Only the literal "false" disables; unrecognized values stay enabled.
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

function parseCommaSeparated(value: string): string[] {
	return value
		.split(",")
		.map((token) => token.trim())
		.filter(Boolean);
}

function parseSpawning(raw: string | undefined): true | string[] | false {
	if (raw === undefined || raw === "false") return false;

	if (raw === "true") return true;
	const names = parseCommaSeparated(raw);

	for (const name of names) {
		if (RESERVED_SPAWNING_NAMES.has(name)) {
			throw new Error(`Invalid spawning value: reserved agent name "${name}" cannot appear in a spawn list.`);
		}
	}

	return names;
}

function parsePositiveInteger(key: string, raw: string | undefined, present: boolean): number | undefined {
	if (!present) return undefined;

	if (raw === undefined || !/^\d+$/.test(raw) || !Number.isSafeInteger(Number(raw)) || Number(raw) <= 0) {
		throw new Error(`${key} must be a positive safe integer greater than 0.`);
	}

	return Number(raw);
}

/**
 * Resolve the `on-timeout` policy, rejecting anything unrecognised.
 *
 * This one fails closed on purpose. Silently taking the permissive default
 * would mean a typo like `block-resuem` re-enables resume for exactly the
 * agent that asked to be protected from a second partial run.
 */
function parseOnTimeout(
	raw: string | undefined,
	present: boolean,
	path: string,
): "report" | "block-resume" | undefined {
	if (!present) return undefined;

	if (raw === "report" || raw === "block-resume") return raw;
	throw new Error(`on-timeout must be "report" or "block-resume" (got ${JSON.stringify(raw ?? "")}) in ${path}.`);
}

/**
 * Resolve the `llm-as-a-verifier` flag, rejecting anything but `true`/`false`.
 *
 * The candidate count moved to `llm-as-a-verifier-candidates` (ticket 10), so
 * an integer here is a stale or mistyped definition. Accepting it would either
 * guess a count the author meant to put on the sibling field or silently run
 * the default — both wrong, so it fails agent loading instead.
 */
function parseLlmAsVerifier(raw: string | undefined, present: boolean, path: string): boolean | undefined {
	if (!present) return undefined;

	if (raw === "true" || raw === "false") return raw === "true";
	throw new Error(`llm-as-a-verifier must be "true" or "false" (got ${JSON.stringify(raw ?? "")}) in ${path}.`);
}

/**
 * Resolve `llm-as-a-verifier-candidates`. Invalid values fail agent loading
 * rather than falling back to the default: a typo must never silently turn a
 * 5-candidate fan-out into 3.
 */
function parseLlmAsVerifierCandidates(raw: string | undefined, present: boolean, path: string): number | undefined {
	if (!present) return undefined;
	const message = `llm-as-a-verifier-candidates must be an integer >= 2 (got ${JSON.stringify(raw ?? "")}) in ${path}.`;

	if (raw === undefined || !/^\d+$/.test(raw) || !Number.isSafeInteger(Number(raw)) || Number(raw) < 2) {
		throw new Error(message);
	}

	return Number(raw);
}

/**
 * Resolve `llm-as-a-verifier-model`, storing the canonical ref. The value is
 * validated here so an unparseable ref fails agent loading — before any
 * candidate spend — instead of exploding inside the bridge later.
 */
function parseLlmAsVerifierModel(raw: string | undefined, present: boolean, path: string): string | null | undefined {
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

/**
 * Resolve `llm-as-a-verifier-criteria`. The value is stored verbatim — a
 * built-in name or a path — and resolved to an absolute file at pre-flight
 * (ticket 10), where an unresolvable file aborts the launch before any spend.
 */
function parseLlmAsVerifierCriteria(raw: string | undefined, present: boolean, path: string): string | undefined {
	if (!present) return undefined;

	if (raw === undefined || !raw.trim()) {
		throw new Error(
			`llm-as-a-verifier-criteria must be a built-in name (generic, code-change, research) or a path (got ${JSON.stringify(raw ?? "")}) in ${path}.`,
		);
	}

	return raw.trim();
}

function parseVisibleTo(raw: string | undefined): string[] {
	if (raw === undefined) return ["all"];
	const names = parseCommaSeparated(raw);

	if (names.includes("all") && names.length > 1) {
		throw new Error('visible-to cannot mix "all" with other agent names.');
	}

	return names;
}

export type ResolveAgentCwd = (cwdHint: string | null, baseCwd: string) => string;

export function getEffectiveAgentDefinitions(
	baseCwd = process.cwd(),
	options: { includeDisabled?: boolean } = {},
): ResolvedAgentDefinition[] {
	const configDir = getAgentConfigDir();
	const agents = new Map<string, ResolvedAgentDefinition>();
	const knownNames = new Set<string>();

	const dirs = [
		{
			path: join(configDir, "agents"),
			source: "global" as const,
			cwdBase: configDir,
		},
		{
			path: join(baseCwd, ".pi", "agents"),
			source: "project" as const,
			cwdBase: baseCwd,
		},
	];

	for (const { path: dir, source, cwdBase } of dirs) {
		if (!existsSync(dir)) continue;

		for (const file of readdirSync(dir)
			.filter((entry) => entry.endsWith(".md"))
			.toSorted((a, b) => a.localeCompare(b))) {
			const definition = parseAgentDefinition(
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

/**
 * Rewrite the `enabled` frontmatter key of an agent file in place.
 *
 * Only the `enabled:` line changes; the rest of the file is preserved
 * byte-for-byte, so comments, key order, and the agent body survive. The key
 * is appended to the frontmatter block when the file does not set it yet.
 * Node fs only — no shell, so the behavior is identical on every platform.
 */
export function setAgentEnabled(agentPath: string, enabled: boolean): void {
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
): AgentDefaults | null {
	const resolvedBaseCwd = resolveAgentCwd(cwdHint ?? null, baseCwd);

	return getEffectiveAgentDefinitions(resolvedBaseCwd).find((agent) => agent.name === agentName) ?? null;
}
