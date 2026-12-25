export const IGNORE_CASE_PREFIX = "(?i)";

export interface SearchPattern {
	search: string;
	source: string;
	flags: string;
}

type CompiledSearch = { kind: "ok"; pattern: SearchPattern } | { kind: "error"; message: string };

const ECHO_CHARS = 200;

export function clip(text: string, chars = ECHO_CHARS) {
	return text.length > chars ? `${text.slice(0, chars)}… (${text.length} chars)` : text;
}

function compiled(source: string, flags: string) {
	const pattern = new RegExp(source, flags);
	pattern.test("");
	pattern.test("\u0100");

	return pattern;
}

export function compileSearch(search: string) {
	const ignoreCase = search.startsWith(IGNORE_CASE_PREFIX);
	const source = ignoreCase ? search.slice(IGNORE_CASE_PREFIX.length) : search;
	const flags = ignoreCase ? "gim" : "gm";

	if (source === "") return { kind: "error", message: "search is empty: give a pattern" } satisfies CompiledSearch;

	try {
		const unicode = compiled(source, `${flags}u`);

		return { kind: "ok", pattern: { search, source, flags: unicode.flags } } satisfies CompiledSearch;
	} catch {
		// WARNING: the u flag refuses needless escapes such as `\-`; such a pattern runs without it and matches UTF-16 units.
		try {
			const plain = compiled(source, flags);

			return { kind: "ok", pattern: { search, source, flags: plain.flags } } satisfies CompiledSearch;
		} catch (error) {
			const reason = (error instanceof Error ? error.message : String(error)).replace(
				`/${source}/`,
				`/${clip(source)}/`,
			);

			return {
				kind: "error",
				message: `search pattern ${JSON.stringify(clip(search))} is not a valid JavaScript regular expression: ${clip(reason)}`,
			} satisfies CompiledSearch;
		}
	}
}
