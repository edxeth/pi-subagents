import { getMcpEntries, hasMcpEntryPoint } from "./builtin-extension-policy.ts";
import { BUILTIN_TOOL_NAMES, isToolModifier, normalizeToolMode } from "./policy.ts";
import { commaSeparated } from "../agents/frontmatter.ts";
import type { DeniedTools } from "./tool-name-pattern.ts";
import { SUBAGENT_DONE_TOOL_NAME, SUBAGENT_MESSAGE_TOOL_NAME, SUBAGENT_WAIT_ANSWER_TOOL_NAME } from "./tool-names.ts";

const KNOWN_TOOL_NAMES = new Set<string>([
	...BUILTIN_TOOL_NAMES,
	SUBAGENT_DONE_TOOL_NAME,
	SUBAGENT_MESSAGE_TOOL_NAME,
	SUBAGENT_WAIT_ANSWER_TOOL_NAME,
]);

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

function getEntryTypoWarning(entry: string) {
	if (entry.includes("*")) return null;
	const name = isToolModifier(entry) ? entry.slice(1) : entry;

	if (KNOWN_TOOL_NAMES.has(name)) return null;
	const suggestion = findLikelyBuiltinTypo(name);

	if (!suggestion) return null;

	return (
		`Warning: tool ${JSON.stringify(name)} in tools: may be a typo of built-in "${suggestion}". ` +
		`Pi silently drops unknown tool names, so if this is a typo the child runs without it. ` +
		`If ${JSON.stringify(name)} is an intentional custom/extension tool, ignore this warning and make sure the extension that registers it is loaded.`
	);
}

function getFirstTypoWarning(tools: string | undefined) {
	const mode = normalizeToolMode(tools);

	if (mode !== "list" && mode !== "modifiers") return null;

	for (const entry of commaSeparated(tools)) {
		const warning = getEntryTypoWarning(entry);

		if (warning) return warning;
	}

	return null;
}

function getHyphenWarning(entry: string, mode: ReturnType<typeof normalizeToolMode>) {
	const suggestion = entry.replaceAll("-", "_");

	const filtering =
		mode === "list"
			? ` An "mcp__" entry also turns on MCP filtering, so MCP tools that no other entry matches are removed.`
			: "";

	return (
		`Warning: tools: entry ${JSON.stringify(entry)} matches no built-in MCP tool: Pi writes "-" in server and tool names as "_" ` +
		`(for example ${JSON.stringify(suggestion)}).${filtering}`
	);
}

const NO_ENTRY_POINT_WARNING =
	`Warning: tools: has "mcp__" entries but selects neither "codemode" nor "tool_search", the standard ways to reach MCP tools. ` +
	`Only MCP tools with "direct" exposure are declared to the model; other MCP tools need a custom tool that calls them.`;

export interface BuiltinToolSelection {
	denied: DeniedTools;
	extensions: readonly string[] | undefined;
}

function getMcpWarnings(tools: string | undefined, { denied, extensions }: BuiltinToolSelection) {
	const mode = normalizeToolMode(tools);
	const mcpEntries = getMcpEntries(tools, denied);
	const warnings = mcpEntries.filter((entry) => entry.includes("-")).map((entry) => getHyphenWarning(entry, mode));

	if (mode === "list" && mcpEntries.length > 0 && !hasMcpEntryPoint(tools, denied, extensions))
		warnings.push(NO_ENTRY_POINT_WARNING);

	return warnings;
}

// WARNING: pass null for a child whose Pi does not apply the built-in tool policy: the MCP warnings do not hold there.
export function getToolsValueWarnings(tools: string | undefined, selection: BuiltinToolSelection | null) {
	const typo = getFirstTypoWarning(tools);
	const mcp = selection ? getMcpWarnings(tools, selection) : [];

	return typo ? [typo, ...mcp] : mcp;
}
