import { normalizeToolMode, parseToolNames, type SubagentToolsWarning } from "./policy.ts";

/**
 * Pi's built-in extensions provide `codemode`, `tool_search` and the MCP tools,
 * and `--no-extensions` turns them off. When `extensions:` narrows the child's
 * extension set, naming one of those tools in `tools:` would silently get a
 * child without it, so the matching `builtin:<name>` spec is implied here.
 */
const CODEMODE_EXTENSION = "builtin:codemode";

const TOOL_SEARCH_EXTENSION = "builtin:tool-search";

const MCP_EXTENSION = "builtin:mcp";

const CODEMODE_TOOL = "codemode";

const TOOL_SEARCH_TOOL = "tool_search";

const MCP_RESOURCE_TOOLS = ["list_mcp_resources", "list_mcp_resource_templates", "read_mcp_resource"];

/** Pi names every MCP server tool `mcp__<server>__<tool>`, and a `--tools` entry with this prefix turns on MCP filtering. */
const MCP_TOOL_PREFIX = "mcp__";

/** First Pi release where `--tools` keeps MCP tools unless an entry starts with `mcp__` (earlier releases removed them). */
const MIN_PI_VERSION = { major: 1, minor: 0, patch: 4 };

const SEMVER = /^(\d+)\.(\d+)\.(\d+)(-[0-9A-Za-z.-]+)?(\+[0-9A-Za-z.-]+)?$/;

/**
 * Whether a tool-name entry matches a tool name. Mirrors Pi's `--tools` and
 * `--exclude-tools` rule: an entry without `*` is an exact name, and `*` in a
 * pattern matches any characters. Only `deny-tools` handling and the entry-point
 * warning use patterns; an implied built-in always needs an exact name.
 */
function entryMatches(entry: string, name: string): boolean {
	if (!entry.includes("*")) return entry === name;

	const source = entry
		.split("*")
		.map((part) => part.replace(/[.+?^${}()|[\]\\]/g, "\\$&"))
		.join(".*");

	return new RegExp(`^${source}$`).test(name);
}

function isDenied(denied: ReadonlySet<string>, name: string): boolean {
	return [...denied].some((entry) => entryMatches(entry, name));
}

/** The names a `+name`/`-name` list leaves added to Pi's default selection, in order of first addition. */
function getNetAddedTools(entries: string[]): string[] {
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
	/** Allowlist entries (names or patterns), or the net `+name` additions, without entries the deny list removes. */
	entries: string[];
}

/**
 * The entries of an effective `tools:` value that can select tools. `all`,
 * `none` and an omitted value select no named tool. An entry counts as denied
 * when a deny entry matches its text, which is exact for names and conservative
 * for patterns.
 */
function selectToolEntries(tools: string | undefined, denied: ReadonlySet<string>): ToolSelection {
	const mode = normalizeToolMode(tools);

	if (!tools || (mode !== "list" && mode !== "modifiers")) return { form: "other", entries: [] };
	const names = parseToolNames(tools);
	const entries = mode === "modifiers" ? getNetAddedTools(names) : names;

	return { form: mode, entries: entries.filter((entry) => !isDenied(denied, entry)) };
}

/** Whether an exact entry names the tool and `deny-tools` leaves it. */
function selectsByName(entries: string[], tool: string, denied: ReadonlySet<string>): boolean {
	return !isDenied(denied, tool) && entries.includes(tool);
}

/** Whether a `*` pattern entry matches the tool and `deny-tools` leaves it. */
function selectsByPattern(entries: string[], tool: string, denied: ReadonlySet<string>): boolean {
	return !isDenied(denied, tool) && entries.some((entry) => entry.includes("*") && entryMatches(entry, tool));
}

/**
 * Built-in extension specs that an effective `tools:` value implies, after
 * `deny-tools` handling; `[]` when none.
 *
 * Exact entry names only; a `*` pattern (`code*`, `tool_*`, a bare `*`) implies nothing.
 *
 * - `codemode` implies `builtin:codemode`.
 * - `tool_search` implies `builtin:tool-search`.
 * - An entry starting with `mcp__`, or an exact MCP resource tool name, implies `builtin:mcp`.
 *   `codemode` or `tool_search` alone never does: with a narrowed `extensions:`
 *   list, an `mcp__` entry is the opt-in to MCP.
 */
export function getImpliedBuiltinExtensions(tools: string | undefined, denied: ReadonlySet<string>): string[] {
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

/**
 * Pi turns on MCP filtering only for a plain allowlist. A `+name`/`-name` list
 * changes the default selection and leaves MCP tools that no entry names alone.
 */
function getHyphenWarning(entry: string, form: "list" | "modifiers"): SubagentToolsWarning {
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
	};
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

/** Whether `codemode` or `tool_search` is reachable from these entries (see `getBuiltinToolWarnings` for `extensions`). */
function hasEntryPoint(
	entries: string[],
	denied: ReadonlySet<string>,
	extensions: readonly string[] | undefined,
): boolean {
	return ENTRY_POINTS.some(
		({ tool, extension }) =>
			selectsByName(entries, tool, denied) ||
			((extensions === undefined || extensions.includes(extension)) && selectsByPattern(entries, tool, denied)),
	);
}

/**
 * Non-blocking warnings about MCP selection traps in an effective `tools:`
 * value, after `deny-tools` handling, in a stable order: one per `mcp__` entry
 * that contains `-` (Pi writes `-` as `_`, so it can match nothing), then the
 * missing-entry-point warning. A bare `mcp` entry is a tool name of the
 * pi-mcp-adapter extension and warns about nothing.
 *
 * `extensions` is the child's effective extension selection: the explicit list
 * plus the implied built-ins, or `undefined` when `extensions:` is omitted or
 * `all` (Pi then loads every built-in). An exact `codemode` or `tool_search`
 * entry always counts: it loads its built-in. A `*` pattern matches those tools
 * by name, but B1 never loads a built-in for it, so it only counts as an entry
 * point when that built-in is in the selection.
 */
export function getBuiltinToolWarnings(
	tools: string | undefined,
	denied: ReadonlySet<string>,
	extensions?: readonly string[],
): SubagentToolsWarning[] {
	const { form, entries } = selectToolEntries(tools, denied);
	const mcpEntries = entries.filter((entry) => entry.startsWith(MCP_TOOL_PREFIX));
	const hyphenated = mcpEntries.filter((entry) => entry.includes("-"));

	const warnings = hyphenated.map((entry) => getHyphenWarning(entry, form === "modifiers" ? "modifiers" : "list"));

	if (form === "list" && mcpEntries.length > 0 && !hasEntryPoint(entries, denied, extensions))
		warnings.push(NO_ENTRY_POINT_WARNING);

	return warnings;
}

/**
 * Whether the running Pi's `--tools` rules are the ones this policy assumes:
 * 1.0.4 or later. A prerelease of 1.0.4 counts as older, like semver orders it.
 * Throws on a version this function cannot read, so a wrong gate never passes silently.
 */
export function supportsBuiltinToolPolicy(piVersion: string): boolean {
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
