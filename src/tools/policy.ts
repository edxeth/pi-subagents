import type { AgentDefaults } from "../agents/definitions.ts";
import { markSubagentBatchBlocking } from "../runtime/state.ts";
import type { SubagentParamsInput } from "../types.ts";
import {
	EXEC_COMMAND_TOOL_NAME,
	PI_SUBAGENT_EXEC_COMMAND,
	SPAWNING_TOOL_NAMES,
	SUBAGENT_DONE_TOOL_NAME,
	SUBAGENT_MESSAGE_TOOL_NAME,
	SUBAGENT_STATUS_TOOL_NAME,
	SUBAGENT_TOOL_NAME,
	SUBAGENT_WAIT_ANSWER_TOOL_NAME,
} from "./tool-names.ts";
import { toolEntryMatches } from "./tool-name-pattern.ts";

const BUILTIN_TOOL_NAMES = new Set(["read", "bash", "powershell", "edit", "write", "grep", "find", "ls"]);

const KNOWN_TOOL_NAMES = new Set<string>([
	...BUILTIN_TOOL_NAMES,
	SUBAGENT_DONE_TOOL_NAME,
	SUBAGENT_MESSAGE_TOOL_NAME,
	SUBAGENT_WAIT_ANSWER_TOOL_NAME,
]);

export function resolveDenyTools(agentDefs: AgentDefaults | null) {
	const denied = new Set<string>();

	if (!agentDefs) return denied;

	if (!agentDefs.spawning) {
		for (const t of SPAWNING_TOOL_NAMES) denied.add(t);
	}

	if (agentDefs.denyTools) {
		for (const t of agentDefs.denyTools
			.split(",")
			.map((s) => s.trim())
			.filter(Boolean)) {
			denied.add(t);
		}
	}

	return denied;
}

export function parseToolNames(tools: string) {
	return tools
		.split(",")
		.map((tool) => tool.trim())
		.filter(Boolean);
}

function isToolModifier(entry: string) {
	return entry.startsWith("+") || entry.startsWith("-");
}

export function getSubagentToolsError(tools?: string) {
	if (!tools) return null;
	const mode = normalizeToolMode(tools);

	if (mode === "list") return getMixedToolFormsError(tools);

	if (mode === "modifiers") return getModifierPatternError(tools);

	return null;
}

function getMixedToolFormsError(tools: string) {
	if (!parseToolNames(tools).some(isToolModifier)) return null;

	return (
		`Error: tools: ${JSON.stringify(tools)} mixes tool names with +name/-name entries, which Pi rejects. ` +
		`Use an allowlist such as "read, bash, codemode" or only +name/-name entries such as "+codemode, -write".`
	);
}

function getModifierPatternError(tools: string) {
	const pattern = parseToolNames(tools).find((entry) => entry.includes("*"));

	if (!pattern) return null;

	return `Error: tools: entry ${JSON.stringify(pattern)} is a pattern; +name and -name entries take exact tool names.`;
}

function isAdjacentTransposition(aChars: string[], bChars: string[], i: number, j: number) {
	return i > 1 && j > 1 && aChars[i - 1] === bChars[j - 2] && aChars[i - 2] === bChars[j - 1];
}

function damerauLevenshtein(a: string, b: string) {
	const aChars = Array.from(a);
	const bChars = Array.from(b);
	const aLen = aChars.length;
	const bLen = bChars.length;

	if (aLen === 0) return bLen;

	if (bLen === 0) return aLen;

	const previousPrevious = Array.from({ length: bLen + 1 }, () => 0);
	const previous = Array.from({ length: bLen + 1 }, (_, j) => j);
	const current = Array.from({ length: bLen + 1 }, () => 0);

	for (let i = 1; i <= aLen; i++) {
		current[0] = i;

		for (let j = 1; j <= bLen; j++) {
			const cost = aChars[i - 1] === bChars[j - 1] ? 0 : 1;
			current[j] = Math.min(previous[j] + 1, current[j - 1] + 1, previous[j - 1] + cost);

			if (isAdjacentTransposition(aChars, bChars, i, j)) {
				current[j] = Math.min(current[j], previousPrevious[j - 2] + 1);
			}
		}

		previousPrevious.splice(0, bLen + 1, ...previous);
		previous.splice(0, bLen + 1, ...current);
	}

	return previous[bLen];
}

function findLikelyBuiltinTypo(tool: string) {
	let best: string | null = null;
	let bestDistance = Number.POSITIVE_INFINITY;

	for (const builtin of BUILTIN_TOOL_NAMES) {
		const distance = damerauLevenshtein(tool, builtin);

		if (distance < bestDistance) {
			bestDistance = distance;
			best = builtin;
		}
	}

	return bestDistance === 1 ? best : null;
}

export interface SubagentToolsWarning {
	name: string;
	suggestion: string;
	message: string;
}

export function getSubagentToolsWarning(tools?: string) {
	if (!tools) return null;
	const mode = normalizeToolMode(tools);

	if (mode !== "list" && mode !== "modifiers") return null;

	for (const entry of parseToolNames(tools)) {
		const warning = getEntryTypoWarning(entry);

		if (warning) return warning;
	}

	return null;
}

function getEntryTypoWarning(entry: string) {
	if (entry.includes("*")) return null;
	const name = isToolModifier(entry) ? entry.slice(1) : entry;

	if (KNOWN_TOOL_NAMES.has(name)) return null;
	const suggestion = findLikelyBuiltinTypo(name);

	if (!suggestion) return null;

	return {
		name,
		suggestion,
		message:
			`Warning: tool ${JSON.stringify(name)} in tools: may be a typo of built-in "${suggestion}". ` +
			`Pi silently drops unknown tool names, so if this is a typo the child runs without it. ` +
			`If ${JSON.stringify(name)} is an intentional custom/extension tool, ignore this warning and make sure the extension that registers it is loaded.`,
	} satisfies SubagentToolsWarning;
}

export function getBackgroundAutoExitWarning(agentDefs: AgentDefaults | null, usesBackgroundLaunch: boolean) {
	if (!usesBackgroundLaunch || agentDefs?.autoExit !== false) return null;

	return {
		name: "auto-exit",
		suggestion: "true",
		message: "Warning: background launches always use auto-exit: true; auto-exit: false is ignored.",
	} satisfies SubagentToolsWarning;
}

export function applySynchronousLaunchPolicy(
	params: SubagentParamsInput,
	agentDefs: AgentDefaults | null,
	usesBackgroundLaunch: boolean,
	forceSynchronousLaunch: boolean,
) {
	if (forceSynchronousLaunch) {
		params.async = false;
		params.blocking = true;
		markSubagentBatchBlocking();
	}

	return launchForcesAutoExit(usesBackgroundLaunch, forceSynchronousLaunch) && agentDefs?.autoExit !== true
		? true
		: undefined;
}

export function launchForcesAutoExit(usesBackgroundLaunch: boolean, forceSynchronousLaunch: boolean) {
	return usesBackgroundLaunch || forceSynchronousLaunch;
}

export function normalizeToolMode(tools?: string) {
	if (!tools) return "default";
	const normalized = tools.trim().toLowerCase();

	if (normalized === "all") return "all";

	if (normalized === "none") return "none";
	const entries = parseToolNames(tools);

	return entries.length > 0 && entries.every(isToolModifier) ? "modifiers" : "list";
}

function getChildProtocolToolNames(deniedTools: Set<string>, spawningAllowed: boolean) {
	const protocolTools = [];

	if (!deniedTools.has(SUBAGENT_DONE_TOOL_NAME)) {
		protocolTools.push(SUBAGENT_DONE_TOOL_NAME);
	}

	if (!deniedTools.has(SUBAGENT_MESSAGE_TOOL_NAME)) protocolTools.push(SUBAGENT_MESSAGE_TOOL_NAME);

	if (!deniedTools.has(SUBAGENT_WAIT_ANSWER_TOOL_NAME)) protocolTools.push(SUBAGENT_WAIT_ANSWER_TOOL_NAME);

	if (spawningAllowed) {
		for (const spawningTool of SPAWNING_TOOL_NAMES) {
			if (!deniedTools.has(spawningTool)) protocolTools.push(spawningTool);
		}

		if (!deniedTools.has(SUBAGENT_STATUS_TOOL_NAME)) protocolTools.push(SUBAGENT_STATUS_TOOL_NAME);

		if (!deniedTools.has(EXEC_COMMAND_TOOL_NAME)) protocolTools.push(EXEC_COMMAND_TOOL_NAME);
	}

	return protocolTools;
}

export function getSubagentToolAllowlist(tools?: string, deniedTools = new Set<string>(), spawningAllowed = false) {
	if (normalizeToolMode(tools) !== "list" || !tools) return [];

	const allowlist = parseToolNames(tools);

	allowlist.push(...getChildProtocolToolNames(deniedTools, spawningAllowed));

	return [...new Set(allowlist)];
}

function modifiersEndWithExecCommand(entries: string[]) {
	let named = false;

	for (const entry of entries) {
		if (entry === `+${EXEC_COMMAND_TOOL_NAME}`) named = true;
		else if (entry === `-${EXEC_COMMAND_TOOL_NAME}`) named = false;
	}

	return named;
}

// WARNING: docs/background-jobs.md gives the rule: the exact name in an allowlist, or +exec_command; a pattern never opts in, and deny-tools wins. A later -exec_command undoes +exec_command, and any deny-tools entry that matches the name counts.
export function execCommandOptedIn(tools: string | undefined, deniedTools: Iterable<string>) {
	for (const entry of deniedTools) if (toolEntryMatches(entry, EXEC_COMMAND_TOOL_NAME)) return false;

	const mode = normalizeToolMode(tools);
	const entries = parseToolNames(tools ?? "");

	if (mode === "list") return entries.includes(EXEC_COMMAND_TOOL_NAME);

	return mode === "modifiers" && modifiersEndWithExecCommand(entries);
}

// WARNING: set at every launch, also blank, so an inherited opt-in never reaches a child that did not opt in; a child that can spawn has the tool from pi-subagents itself.
export function execCommandOptInEnv(
	tools: string | undefined,
	deniedTools: Iterable<string>,
	spawningAllowed: boolean,
) {
	const denied = [...deniedTools];
	const spawns = spawningAllowed && !denied.some((entry) => toolEntryMatches(entry, SUBAGENT_TOOL_NAME));

	return { [PI_SUBAGENT_EXEC_COMMAND]: !spawns && execCommandOptedIn(tools, denied) ? "1" : "" };
}

export function addToolModeDeniedNames(deniedTools: Set<string>, tools?: string) {
	if (normalizeToolMode(tools) !== "none") return deniedTools;

	for (const tool of BUILTIN_TOOL_NAMES) deniedTools.add(tool);

	return deniedTools;
}

export function getSubagentToolLaunchArgs(tools?: string, deniedTools = new Set<string>(), spawningAllowed = false) {
	const args: string[] = [];
	const toolMode = normalizeToolMode(tools);

	if (toolMode === "none") {
		args.push("--no-builtin-tools");
	} else if (toolMode === "modifiers") {
		args.push("--tools", parseToolNames(tools ?? "").join(","));
	} else if (toolMode === "list") {
		const allowlist = getSubagentToolAllowlist(tools, deniedTools, spawningAllowed);

		if (allowlist.length > 0) args.push("--tools", allowlist.join(","));
		else args.push("--no-tools");
	}

	if (deniedTools.size > 0) args.push("--exclude-tools", [...deniedTools].join(","));

	return args;
}
