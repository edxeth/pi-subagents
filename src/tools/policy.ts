import type { AgentDefaults } from "../agents/definitions.ts";
import { isSetTabTitleToolEnabled } from "../agents/titles.ts";
import { markSubagentBatchBlocking } from "../runtime/state.ts";
import type { SubagentParamsInput } from "../types.ts";
import {
	BACKGROUND_COMMAND_TOOL_NAME,
	SET_TAB_TITLE_TOOL_NAME,
	SPAWNING_TOOL_NAMES,
	SUBAGENT_DONE_TOOL_NAME,
	SUBAGENT_MESSAGE_TOOL_NAME,
	SUBAGENT_STATUS_TOOL_NAME,
	SUBAGENT_WAIT_ANSWER_TOOL_NAME,
} from "./tool-names.ts";

const BUILTIN_TOOL_NAMES = new Set(["read", "bash", "powershell", "edit", "write", "grep", "find", "ls"]);

/**
 * Names pi-subagents can validate at the parent boundary. Extension/custom tool
 * names cannot be validated here because the parent never loads the child's
 * extensions, so it cannot know which names they will register.
 */
const KNOWN_TOOL_NAMES = new Set<string>([
	...BUILTIN_TOOL_NAMES,
	SUBAGENT_DONE_TOOL_NAME,
	SET_TAB_TITLE_TOOL_NAME,
	SUBAGENT_MESSAGE_TOOL_NAME,
	SUBAGENT_WAIT_ANSWER_TOOL_NAME,
]);

/**
 * Resolve the effective set of denied tool names from agent defaults.
 * `spawning` defaults to false; any truthy spawn list or `true` allows spawning tools.
 * `deny-tools` adds individual tool names on top.
 */
export function resolveDenyTools(agentDefs: AgentDefaults | null): Set<string> {
	const denied = new Set<string>();

	if (!agentDefs) return denied;

	// spawning defaults to false → deny all spawning tools unless explicitly enabled
	if (!agentDefs.spawning) {
		for (const t of SPAWNING_TOOL_NAMES) denied.add(t);
	}

	// deny-tools: explicit list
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

export function parseToolNames(tools: string): string[] {
	return tools
		.split(",")
		.map((tool) => tool.trim())
		.filter(Boolean);
}

/** Whether a `tools:` entry adds (`+name`) or removes (`-name`) a tool from Pi's default selection. */
function isToolModifier(entry: string): boolean {
	return entry.startsWith("+") || entry.startsWith("-");
}

/**
 * Reject `tools:` values that Pi's `--tools` refuses, so the launch reports
 * them instead of the child exiting at startup. Pi accepts either an allowlist
 * of names and `*` patterns or a list of only `+name`/`-name` entries with
 * exact names; it rejects a list that mixes both forms.
 */
export function getSubagentToolsError(tools?: string): string | null {
	if (!tools) return null;
	const mode = normalizeToolMode(tools);

	if (mode === "list") return getMixedToolFormsError(tools);

	if (mode === "modifiers") return getModifierPatternError(tools);

	return null;
}

function getMixedToolFormsError(tools: string): string | null {
	if (!parseToolNames(tools).some(isToolModifier)) return null;

	return (
		`Error: tools: ${JSON.stringify(tools)} mixes tool names with +name/-name entries, which Pi rejects. ` +
		`Use an allowlist such as "read, bash, codemode" or only +name/-name entries such as "+codemode, -write".`
	);
}

function getModifierPatternError(tools: string): string | null {
	const pattern = parseToolNames(tools).find((entry) => entry.includes("*"));

	if (!pattern) return null;

	return `Error: tools: entry ${JSON.stringify(pattern)} is a pattern; +name and -name entries take exact tool names.`;
}

/**
 * Damerau-Levenshtein transposition test: adjacent characters `a[i-2..i-1]` and
 * `b[j-2..j-1]` are swapped relative to each other, so the edit is one transposition.
 */
function isAdjacentTransposition(aChars: string[], bChars: string[], i: number, j: number): boolean {
	return i > 1 && j > 1 && aChars[i - 1] === bChars[j - 2] && aChars[i - 2] === bChars[j - 1];
}

function damerauLevenshtein(a: string, b: string): number {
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

function findLikelyBuiltinTypo(tool: string): string | null {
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

/**
 * Detect likely built-in typos in `tools:` at the parent boundary. A name that
 * is not known and sits within Damerau-Levenshtein distance 1 of a built-in
 * (single-char insertion/deletion/substitution or a transposition) is flagged.
 *
 * This is a NON-BLOCKING hint only. Pi core silently drops unknown tool names,
 * and the parent never loads the child's extensions, so it cannot distinguish a
 * real typo from a legitimate custom tool that happens to be one edit from a
 * built-in (e.g. `hash` vs `bash`, `exit` vs `edit`). Blocking on fuzzy match
 * would reject valid custom tools, so callers must surface this as a warning,
 * never prevent the launch.
 */
export function getSubagentToolsWarning(tools?: string): SubagentToolsWarning | null {
	if (!tools) return null;
	const mode = normalizeToolMode(tools);

	if (mode !== "list" && mode !== "modifiers") return null;

	for (const entry of parseToolNames(tools)) {
		const warning = getEntryTypoWarning(entry);

		if (warning) return warning;
	}

	return null;
}

function getEntryTypoWarning(entry: string): SubagentToolsWarning | null {
	// A pattern matches tool names by design, so being one edit from a
	// built-in (`read*`, `ls*`) is not a typo signal.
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
	};
}

export function getBackgroundAutoExitWarning(
	agentDefs: AgentDefaults | null,
	usesBackgroundLaunch: boolean,
): SubagentToolsWarning | null {
	if (!usesBackgroundLaunch || agentDefs?.autoExit !== false) return null;

	return {
		name: "auto-exit",
		suggestion: "true",
		message: "Warning: background launches always use auto-exit: true; auto-exit: false is ignored.",
	};
}

export function applySynchronousLaunchPolicy(
	params: SubagentParamsInput,
	agentDefs: AgentDefaults | null,
	usesBackgroundLaunch: boolean,
	forceSynchronousLaunch: boolean,
): true | undefined {
	if (forceSynchronousLaunch) {
		params.async = false;
		params.blocking = true;
		markSubagentBatchBlocking();
	}

	return (usesBackgroundLaunch || forceSynchronousLaunch) && agentDefs?.autoExit !== true ? true : undefined;
}

/**
 * How a `tools:` value selects child tools: Pi's defaults (`default`, `all`),
 * no built-in tools (`none`), an allowlist that also filters which tools Pi
 * registers (`list`), or only `+name`/`-name` changes to Pi's default
 * selection (`modifiers`).
 */
export function normalizeToolMode(tools?: string): "default" | "all" | "none" | "list" | "modifiers" {
	if (!tools) return "default";
	const normalized = tools.trim().toLowerCase();

	if (normalized === "all") return "all";

	if (normalized === "none") return "none";
	const entries = parseToolNames(tools);

	return entries.length > 0 && entries.every(isToolModifier) ? "modifiers" : "list";
}

function getChildProtocolToolNames(deniedTools: Set<string>, spawningAllowed: boolean): string[] {
	const protocolTools = [];

	if (!deniedTools.has(SUBAGENT_DONE_TOOL_NAME)) {
		protocolTools.push(SUBAGENT_DONE_TOOL_NAME);
	}

	// Every child can message its parent, with or without `spawning` (ticket 04). The child extension decides
	// whether it registers the tool (`message-to: none`, the off switch, a verifier attempt, the wrap-up run); Pi
	// ignores an allowlist name nothing registers, so only `deny-tools` needs handling here.
	if (!deniedTools.has(SUBAGENT_MESSAGE_TOOL_NAME)) protocolTools.push(SUBAGENT_MESSAGE_TOOL_NAME);

	// Its companion in a background child (ticket 14), under the same rule.
	if (!deniedTools.has(SUBAGENT_WAIT_ANSWER_TOOL_NAME)) protocolTools.push(SUBAGENT_WAIT_ANSWER_TOOL_NAME);

	if (isSetTabTitleToolEnabled() && !deniedTools.has(SET_TAB_TITLE_TOOL_NAME)) {
		protocolTools.push(SET_TAB_TITLE_TOOL_NAME);
	}

	// `spawning:` is the switch that grants subagent tools; `tools:` narrows the
	// child's work tools. A narrowed `tools:` list must not silently revoke a
	// grant the agent file made, so the spawning tools ride along like the other
	// pi-subagents tools and are removed only through `deny-tools`/spawn policy.
	if (spawningAllowed) {
		for (const spawningTool of SPAWNING_TOOL_NAMES) {
			if (!deniedTools.has(spawningTool)) protocolTools.push(spawningTool);
		}

		// Observation of the child's own children, and the background command that keeps a parent's tool calls short
		// for them (ADR 0007), register with the spawning tools.
		if (!deniedTools.has(SUBAGENT_STATUS_TOOL_NAME)) protocolTools.push(SUBAGENT_STATUS_TOOL_NAME);

		if (!deniedTools.has(BACKGROUND_COMMAND_TOOL_NAME)) protocolTools.push(BACKGROUND_COMMAND_TOOL_NAME);
	}

	return protocolTools;
}

export function getSubagentToolAllowlist(
	tools?: string,
	deniedTools = new Set<string>(),
	spawningAllowed = false,
): string[] {
	if (normalizeToolMode(tools) !== "list" || !tools) return [];

	const allowlist = parseToolNames(tools).filter(
		(tool) => tool !== SET_TAB_TITLE_TOOL_NAME || isSetTabTitleToolEnabled(),
	);

	allowlist.push(...getChildProtocolToolNames(deniedTools, spawningAllowed));

	return [...new Set(allowlist)];
}

export function addToolModeDeniedNames(deniedTools: Set<string>, tools?: string) {
	if (normalizeToolMode(tools) !== "none") return deniedTools;

	for (const tool of BUILTIN_TOOL_NAMES) deniedTools.add(tool);

	return deniedTools;
}

export function getSubagentToolLaunchArgs(
	tools?: string,
	deniedTools = new Set<string>(),
	spawningAllowed = false,
): string[] {
	const args: string[] = [];
	const toolMode = normalizeToolMode(tools);

	if (toolMode === "none") {
		args.push("--no-builtin-tools");
	} else if (toolMode === "modifiers") {
		// Pi applies +name/-name entries to the child's default selection and,
		// unlike an allowlist, keeps every extension tool registered and active,
		// so the protocol tools need no entry here. Denied names still go
		// through --exclude-tools below.
		args.push("--tools", parseToolNames(tools ?? "").join(","));
	} else if (toolMode === "list") {
		const allowlist = getSubagentToolAllowlist(tools, deniedTools, spawningAllowed);

		if (allowlist.length > 0) args.push("--tools", allowlist.join(","));
		else args.push("--no-tools");
	}

	if (deniedTools.size > 0) args.push("--exclude-tools", [...deniedTools].join(","));

	return args;
}
