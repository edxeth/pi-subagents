// WARNING: the same rule as Pi's createToolNameMatcher (core/mcp-servers.js), which Pi does not export: `*` matches any run of characters, every other character itself.
export function toolEntryMatches(entry: string, name: string) {
	if (!entry.includes("*")) return entry === name;

	const source = entry
		.split("*")
		.map((part) => part.replace(/[.+?^${}()|[\]\\]/g, "\\$&"))
		.join(".*");

	return new RegExp(`^${source}$`).test(name);
}
