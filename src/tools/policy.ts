import type { AgentDefaults } from "../agents/definitions.ts";
import {
	EXEC_COMMAND_TOOL_NAME,
	SPAWNING_TOOL_NAMES,
	SUBAGENT_DONE_TOOL_NAME,
	SUBAGENT_MESSAGE_TOOL_NAME,
	SUBAGENT_STATUS_TOOL_NAME,
	SUBAGENT_TOOL_NAME,
	SUBAGENT_WAIT_ANSWER_TOOL_NAME,
} from "./tool-names.ts";
import { type DeniedTools, isToolDenied } from "./tool-name-pattern.ts";

export const BUILTIN_TOOL_NAMES = new Set(["read", "bash", "powershell", "edit", "write", "grep", "find", "ls"]);

export function parseToolNames(tools: string | undefined) {
	return (tools ?? "")
		.split(",")
		.map((tool) => tool.trim())
		.filter(Boolean);
}

export function resolveDenyTools(agentDefs: AgentDefaults | null, tools = agentDefs?.tools) {
	const spawning = agentDefs && !agentDefs.spawning ? SPAWNING_TOOL_NAMES : [];
	const builtins = normalizeToolMode(tools) === "none" ? BUILTIN_TOOL_NAMES : [];

	return new Set([...spawning, ...parseToolNames(agentDefs?.denyTools), ...builtins]);
}

export function isToolModifier(entry: string) {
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

function getChildProtocolToolNames(deniedTools: ReadonlySet<string>, spawningAllowed: boolean) {
	const protocolTools = [SUBAGENT_DONE_TOOL_NAME, SUBAGENT_MESSAGE_TOOL_NAME, SUBAGENT_WAIT_ANSWER_TOOL_NAME];

	const spawningTools = spawningAllowed
		? [...SPAWNING_TOOL_NAMES, SUBAGENT_STATUS_TOOL_NAME, EXEC_COMMAND_TOOL_NAME]
		: [];

	return [...protocolTools, ...spawningTools].filter((name) => !deniedTools.has(name));
}

function getNetAddedTools(modifiers: string[]) {
	const added = new Set<string>();

	for (const entry of modifiers) {
		const name = entry.slice(1);

		if (entry.startsWith("+")) added.add(name);
		else added.delete(name);
	}

	return [...added];
}

export function getSelectedTools(tools: string | undefined) {
	const mode = normalizeToolMode(tools);

	if (mode === "list") return parseToolNames(tools);

	return mode === "modifiers" ? getNetAddedTools(parseToolNames(tools)) : [];
}

// WARNING: README (exec_command) gives the rule: the exact name in an allowlist, or +exec_command not undone by a later -exec_command; a pattern never opts in, and any deny-tools entry that matches it wins.
export function execCommandOptedIn(tools: string | undefined, deniedTools: DeniedTools) {
	return !isToolDenied(deniedTools, EXEC_COMMAND_TOOL_NAME) && getSelectedTools(tools).includes(EXEC_COMMAND_TOOL_NAME);
}

// WARNING: a child that can spawn has the tool from pi-subagents itself.
export function childHelperGetsExecCommand(
	tools: string | undefined,
	deniedTools: DeniedTools,
	spawningAllowed: boolean,
) {
	const spawns = spawningAllowed && !isToolDenied(deniedTools, SUBAGENT_TOOL_NAME);

	return !spawns && execCommandOptedIn(tools, deniedTools);
}

export function getSubagentToolLaunchArgs(
	tools: string | undefined,
	deniedTools: ReadonlySet<string>,
	spawningAllowed: boolean,
) {
	const args: string[] = [];
	const toolMode = normalizeToolMode(tools);

	if (toolMode === "none") {
		args.push("--no-builtin-tools");
	} else if (toolMode === "modifiers") {
		args.push("--tools", parseToolNames(tools).join(","));
	} else if (toolMode === "list") {
		const allowlist = new Set([...parseToolNames(tools), ...getChildProtocolToolNames(deniedTools, spawningAllowed)]);

		if (allowlist.size > 0) args.push("--tools", [...allowlist].join(","));
		else args.push("--no-tools");
	}

	if (deniedTools.size > 0) args.push("--exclude-tools", [...deniedTools].join(","));

	return args;
}
