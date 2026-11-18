import { normalizeToolMode, parseToolNames, type SubagentToolsWarning } from "./policy.ts";

const CODEMODE_EXTENSION = "builtin:codemode";

const TOOL_SEARCH_EXTENSION = "builtin:tool-search";

const MCP_EXTENSION = "builtin:mcp";

const CODEMODE_TOOL = "codemode";

const TOOL_SEARCH_TOOL = "tool_search";

const MCP_RESOURCE_TOOLS = ["list_mcp_resources", "list_mcp_resource_templates", "read_mcp_resource"];

const MCP_TOOL_PREFIX = "mcp__";

const MIN_PI_VERSION = { major: 1, minor: 0, patch: 4 };

const SEMVER = /^(\d+)\.(\d+)\.(\d+)(-[0-9A-Za-z.-]+)?(\+[0-9A-Za-z.-]+)?$/;

function entryMatches(entry: string, name: string) {
	if (!entry.includes("*")) return entry === name;

	const source = entry
		.split("*")
		.map((part) => part.replace(/[.+?^${}()|[\]\\]/g, "\\$&"))
		.join(".*");

	return new RegExp(`^${source}$`).test(name);
}

function isDenied(denied: ReadonlySet<string>, name: string) {
	return [...denied].some((entry) => entryMatches(entry, name));
}

function getNetAddedTools(entries: string[]) {
	const added = new Set<string>();

	for (const entry of entries) {
		const name = entry.slice(1);

		if (entry.startsWith("+")) added.add(name);
		else added.delete(name);
	}

	return [...added];
}

interface ToolSelection {
	form: "list" | "modifiers" | "other";
	entries: string[];
}

function selectToolEntries(tools: string | undefined, denied: ReadonlySet<string>) {
	const mode = normalizeToolMode(tools);

	if (!tools || (mode !== "list" && mode !== "modifiers"))
		return { form: "other", entries: [] } satisfies ToolSelection;
	const names = parseToolNames(tools);
	const entries = mode === "modifiers" ? getNetAddedTools(names) : names;

	return { form: mode, entries: entries.filter((entry) => !isDenied(denied, entry)) } satisfies ToolSelection;
}

function selectsByName(entries: string[], tool: string, denied: ReadonlySet<string>) {
	return !isDenied(denied, tool) && entries.includes(tool);
}

function selectsByPattern(entries: string[], tool: string, denied: ReadonlySet<string>) {
	return !isDenied(denied, tool) && entries.some((entry) => entry.includes("*") && entryMatches(entry, tool));
}

export function getImpliedBuiltinExtensions(tools: string | undefined, denied: ReadonlySet<string>) {
	const { entries } = selectToolEntries(tools, denied);
	const implied: string[] = [];

	if (selectsByName(entries, CODEMODE_TOOL, denied)) implied.push(CODEMODE_EXTENSION);

	if (selectsByName(entries, TOOL_SEARCH_TOOL, denied)) implied.push(TOOL_SEARCH_EXTENSION);

	const selectsMcp =
		entries.some((entry) => entry.startsWith(MCP_TOOL_PREFIX)) ||
		MCP_RESOURCE_TOOLS.some((tool) => selectsByName(entries, tool, denied));

	if (selectsMcp) implied.push(MCP_EXTENSION);

	return implied;
}

function getHyphenWarning(entry: string, form: "list" | "modifiers") {
	const suggestion = entry.replaceAll("-", "_");

	const filtering =
		form === "list"
			? ` An "mcp__" entry also turns on MCP filtering, so MCP tools that no other entry matches are removed.`
			: "";

	return {
		name: entry,
		suggestion,
		message:
			`Warning: tools: entry ${JSON.stringify(entry)} matches no built-in MCP tool: Pi writes "-" in server and tool names as "_" ` +
			`(for example ${JSON.stringify(suggestion)}).${filtering}`,
	} satisfies SubagentToolsWarning;
}

const NO_ENTRY_POINT_WARNING: SubagentToolsWarning = {
	name: "mcp__",
	suggestion: CODEMODE_TOOL,
	message:
		`Warning: tools: has "mcp__" entries but selects neither "codemode" nor "tool_search", the standard ways to reach MCP tools. ` +
		`Only MCP tools with "direct" exposure are declared to the model; other MCP tools need a custom tool that calls them.`,
};

const ENTRY_POINTS = [
	{ tool: CODEMODE_TOOL, extension: CODEMODE_EXTENSION },
	{ tool: TOOL_SEARCH_TOOL, extension: TOOL_SEARCH_EXTENSION },
];

function hasEntryPoint(entries: string[], denied: ReadonlySet<string>, extensions: readonly string[] | undefined) {
	return ENTRY_POINTS.some(
		({ tool, extension }) =>
			selectsByName(entries, tool, denied) ||
			((extensions === undefined || extensions.includes(extension)) && selectsByPattern(entries, tool, denied)),
	);
}

export function getBuiltinToolWarnings(
	tools: string | undefined,
	denied: ReadonlySet<string>,
	extensions?: readonly string[],
) {
	const { form, entries } = selectToolEntries(tools, denied);
	const mcpEntries = entries.filter((entry) => entry.startsWith(MCP_TOOL_PREFIX));
	const hyphenated = mcpEntries.filter((entry) => entry.includes("-"));

	const warnings = hyphenated.map((entry) => getHyphenWarning(entry, form === "modifiers" ? "modifiers" : "list"));

	if (form === "list" && mcpEntries.length > 0 && !hasEntryPoint(entries, denied, extensions))
		warnings.push(NO_ENTRY_POINT_WARNING);

	return warnings;
}

export function supportsBuiltinToolPolicy(piVersion: string) {
	const match = SEMVER.exec(piVersion);

	if (!match) {
		throw new Error(
			`Cannot compare Pi version ${JSON.stringify(piVersion)}: expected MAJOR.MINOR.PATCH with an optional -prerelease or +build suffix.`,
		);
	}

	const [major, minor, patch] = [Number(match[1]), Number(match[2]), Number(match[3])];
	const prerelease = match[4] !== undefined;

	if (major !== MIN_PI_VERSION.major) return major > MIN_PI_VERSION.major;

	if (minor !== MIN_PI_VERSION.minor) return minor > MIN_PI_VERSION.minor;

	if (patch !== MIN_PI_VERSION.patch) return patch > MIN_PI_VERSION.patch;

	return !prerelease;
}
