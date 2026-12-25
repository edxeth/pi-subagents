import { getSelectedTools } from "./policy.ts";
import { type DeniedTools, isToolDenied, toolEntryMatches } from "./tool-name-pattern.ts";

const MCP_EXTENSION = "builtin:mcp";

const MCP_RESOURCE_TOOLS = new Set(["list_mcp_resources", "list_mcp_resource_templates", "read_mcp_resource"]);

const MCP_TOOL_PREFIX = "mcp__";

const MCP_ENTRY_POINTS = [
	{ tool: "codemode", extension: "builtin:codemode" },
	{ tool: "tool_search", extension: "builtin:tool-search" },
];

const MIN_PI_VERSION = { major: 1, minor: 0, patch: 4 };

const SEMVER = /^(\d+)\.(\d+)\.(\d+)(-[0-9A-Za-z.-]+)?(\+[0-9A-Za-z.-]+)?$/;

function getAllowedEntries(tools: string | undefined, denied: DeniedTools) {
	return getSelectedTools(tools).filter((entry) => !isToolDenied(denied, entry));
}

export function getMcpEntries(tools: string | undefined, denied: DeniedTools) {
	return getAllowedEntries(tools, denied).filter((entry) => entry.startsWith(MCP_TOOL_PREFIX));
}

export function getImpliedBuiltinExtensions(tools: string | undefined, denied: DeniedTools) {
	const entries = getAllowedEntries(tools, denied);

	const implied = MCP_ENTRY_POINTS.flatMap(({ tool, extension }) => (entries.includes(tool) ? [extension] : []));

	const selectsMcp = entries.some((entry) => entry.startsWith(MCP_TOOL_PREFIX) || MCP_RESOURCE_TOOLS.has(entry));

	return selectsMcp ? [...implied, MCP_EXTENSION] : implied;
}

export function hasMcpEntryPoint(
	tools: string | undefined,
	denied: DeniedTools,
	extensions: readonly string[] | undefined,
) {
	const entries = getAllowedEntries(tools, denied);

	return MCP_ENTRY_POINTS.some(({ tool, extension }) => {
		if (entries.includes(tool)) return true;
		const providerLoads = extensions === undefined || extensions.includes(extension);

		return providerLoads && !isToolDenied(denied, tool) && entries.some((entry) => toolEntryMatches(entry, tool));
	});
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
