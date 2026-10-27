import {
	getBuiltinToolWarnings,
	getImpliedBuiltinExtensions,
	supportsBuiltinToolPolicy,
} from "../../src/tools/builtin-extension-policy.ts";
import { assert, describe, it } from "../support/index.ts";

const NO_DENY: ReadonlySet<string> = new Set<string>();

function implied(tools: string | undefined, ...denied: string[]): string[] {
	return getImpliedBuiltinExtensions(tools, new Set(denied));
}

function warnings(tools: string | undefined, ...denied: string[]): string[] {
	return getBuiltinToolWarnings(tools, new Set(denied)).map((warning) => warning.message);
}

/** Warnings for a child whose effective extension selection is `extensions` (undefined: omitted or `all`). */
function warningsWithExtensions(
	extensions: readonly string[] | undefined,
	tools: string | undefined,
	...denied: string[]
): string[] {
	return getBuiltinToolWarnings(tools, new Set(denied), extensions).map((warning) => warning.message);
}

const NO_ENTRY_POINT = /selects neither "codemode" nor "tool_search"/;

/*
 * Expected values come from Pi's CLI and MCP docs (`docs/cli.md` "--tools",
 * `docs/mcp.md`): built-in extensions provide `codemode`, `tool_search` and the
 * `mcp__<server>__<tool>` / resource tools, `*` in a `--tools` entry matches any
 * characters, and `+name`/`-name` lists change the default selection.
 */
void describe("implied built-in extensions", () => {
	void describe("allowlist form", () => {
		void it("maps each built-in tool to its built-in extension spec", () => {
			assert.deepEqual(implied("read,codemode"), ["builtin:codemode"]);
			assert.deepEqual(implied("read,tool_search"), ["builtin:tool-search"]);
			assert.deepEqual(implied("read,mcp__pen__echo"), ["builtin:mcp"]);
		});

		void it("lists codemode, tool-search, then mcp when all three apply", () => {
			assert.deepEqual(implied("mcp__*,tool_search,codemode"), [
				"builtin:codemode",
				"builtin:tool-search",
				"builtin:mcp",
			]);
		});

		void it("does not load MCP for codemode or tool_search alone", () => {
			assert.deepEqual(implied("read,codemode,tool_search"), ["builtin:codemode", "builtin:tool-search"]);
		});

		void it("implies builtin:mcp for any mcp__ entry, pattern or name", () => {
			assert.deepEqual(implied("mcp__*"), ["builtin:mcp"]);
			assert.deepEqual(implied("read,mcp__chrome_devtools__*"), ["builtin:mcp"]);
			// Hyphenated entries still opt into Pi's MCP filtering, so the opt-in rule sees them.
			assert.deepEqual(implied("read,mcp__chrome-devtools__*"), ["builtin:mcp"]);
		});

		void it("implies builtin:mcp for each MCP resource tool", () => {
			for (const tool of ["list_mcp_resources", "list_mcp_resource_templates", "read_mcp_resource"]) {
				assert.deepEqual(implied(`read,${tool}`), ["builtin:mcp"], tool);
			}
		});

		void it("implies nothing for tools that need no built-in extension", () => {
			assert.deepEqual(implied("read,bash,grep"), []);
			assert.deepEqual(implied("read,subagent_message"), []);
			// pi-mcp-adapter registers a tool named `mcp`; it is not an `mcp__` entry.
			assert.deepEqual(implied("read,grep,mcp"), []);
			assert.deepEqual(implied("read, ,codemodes"), []);
		});

		void it("tolerates whitespace around entries", () => {
			assert.deepEqual(implied(" read , codemode , mcp__* "), ["builtin:codemode", "builtin:mcp"]);
		});
	});

	void describe("patterns", () => {
		// Only exact names add a built-in: the user asked for names, never for pattern matching.
		void it("adds no built-in for a pattern, even one that matches codemode, tool_search, or an MCP resource tool", () => {
			for (const tools of ["read,code*", "read,*mode", "read,c*d*e", "read,tool_*", "read,*_search", "read,*_mcp_*"]) {
				assert.deepEqual(implied(tools), [], tools);
				assert.deepEqual(implied(`+${tools.slice(5)}`), [], `+${tools.slice(5)}`);
			}
		});

		void it("still adds the built-in for the exact name beside a pattern", () => {
			assert.deepEqual(implied("read,code*,codemode"), ["builtin:codemode"]);
			assert.deepEqual(implied("read,tool_*,tool_search"), ["builtin:tool-search"]);
			assert.deepEqual(implied("read,*_mcp_*,read_mcp_resource"), ["builtin:mcp"]);
		});

		void it("treats everything but * as literal text", () => {
			assert.deepEqual(implied("read,code.*"), []);
			assert.deepEqual(implied("read,tool?search"), []);
			assert.deepEqual(implied("read,(codemode)"), []);
		});

		void it("does not match across a pattern's literal prefix or suffix", () => {
			assert.deepEqual(implied("read,codes*"), []);
			assert.deepEqual(implied("read,*codemodes"), []);
		});

		void it("implies nothing for a bare *, so all tools never loads every built-in", () => {
			assert.deepEqual(implied("*"), []);
			assert.deepEqual(implied("read,*"), []);
			assert.deepEqual(implied("read,**"), []);
		});
	});

	void describe("+name/-name form", () => {
		void it("implies the built-ins that a modifier list adds", () => {
			assert.deepEqual(implied("+codemode,-write"), ["builtin:codemode"]);
			assert.deepEqual(implied("+tool_search"), ["builtin:tool-search"]);
			assert.deepEqual(implied("+mcp__fake__echo_nonce"), ["builtin:mcp"]);
			assert.deepEqual(implied("+list_mcp_resources"), ["builtin:mcp"]);
		});

		void it("implies nothing for an entry that is added and then removed", () => {
			assert.deepEqual(implied("+codemode,-codemode"), []);
			assert.deepEqual(implied("+mcp__fake__echo,-mcp__fake__echo"), []);
		});

		void it("keeps an entry that is removed and then added again", () => {
			assert.deepEqual(implied("-codemode,+codemode"), ["builtin:codemode"]);
		});

		void it("implies nothing for removals alone", () => {
			assert.deepEqual(implied("-codemode,-write"), []);
		});
	});

	void describe("tools values that name no tool", () => {
		void it("implies nothing for omitted, all, and none", () => {
			assert.deepEqual(implied(undefined), []);
			assert.deepEqual(implied(""), []);
			assert.deepEqual(implied("all"), []);
			assert.deepEqual(implied("ALL"), []);
			assert.deepEqual(implied("none"), []);
		});
	});

	void describe("deny-tools", () => {
		void it("drops a built-in whose tool is denied by name", () => {
			assert.deepEqual(implied("read,codemode", "codemode"), []);
			assert.deepEqual(implied("read,tool_search", "tool_search"), []);
		});

		void it("drops a built-in whose tool a deny pattern matches", () => {
			assert.deepEqual(implied("read,codemode", "code*"), []);
			assert.deepEqual(implied("read,tool_search", "tool_*"), []);
			assert.deepEqual(implied("read,code*", "codemode"), []);
		});

		void it("keeps the other built-ins when one tool is denied", () => {
			assert.deepEqual(implied("read,codemode,mcp__*", "codemode"), ["builtin:mcp"]);
			assert.deepEqual(implied("read,codemode,mcp__*", "mcp__*"), ["builtin:codemode"]);
		});

		void it("drops builtin:mcp when every mcp__ entry is denied", () => {
			assert.deepEqual(implied("read,mcp__pen__echo", "mcp__pen__echo"), []);
			assert.deepEqual(implied("read,mcp__pen__*", "mcp__*"), []);
		});

		void it("keeps builtin:mcp while a mcp__ entry survives the deny list", () => {
			assert.deepEqual(implied("read,mcp__*", "mcp__pen__*"), ["builtin:mcp"]);
			assert.deepEqual(implied("read,mcp__pen__*,mcp__fake__*", "mcp__pen__*"), ["builtin:mcp"]);
		});

		void it("drops builtin:mcp when the denied resource tool was the only MCP entry", () => {
			assert.deepEqual(implied("read,read_mcp_resource", "read_mcp_resource"), []);
		});

		void it("honors a deny entry for a modifier-form addition", () => {
			assert.deepEqual(implied("+codemode,-write", "codemode"), []);
		});

		void it("ignores deny entries that match nothing selected", () => {
			assert.deepEqual(implied("read,codemode", "bash", "write", "subagent*"), ["builtin:codemode"]);
		});
	});
});

void describe("built-in tool warnings", () => {
	void it("warns about a hyphenated MCP server name and suggests the underscore spelling", () => {
		const [message, ...rest] = warnings("read,codemode,mcp__chrome-devtools__*");

		assert.equal(rest.length, 0);
		assert.match(message, /"mcp__chrome-devtools__\*" matches no built-in MCP tool/);
		assert.match(message, /Pi writes "-" in server and tool names as "_"/);
		assert.match(message, /for example "mcp__chrome_devtools__\*"/);
		assert.match(message, /turns on MCP filtering, so MCP tools that no other entry matches are removed/);
	});

	void it("does not claim that all MCP tools are removed", () => {
		const [message] = warnings("read,codemode,mcp__bad-name__*,mcp__fake__*");

		assert.doesNotMatch(message, /all MCP tools/i);
		assert.doesNotMatch(message, /every MCP tool/i);
	});

	void it("names only the hyphenated entry when a valid mcp__ entry sits beside it", () => {
		const result = warnings("read,codemode,mcp__bad-name__*,mcp__fake__*");

		assert.equal(result.length, 1);
		assert.match(result[0], /"mcp__bad-name__\*"/);
		assert.doesNotMatch(result[0], /mcp__fake__/);
	});

	void it("gives one warning per hyphenated entry, in entry order", () => {
		const result = warnings("codemode,mcp__b-b__*,mcp__a-a__*");

		assert.equal(result.length, 2);
		assert.match(result[0], /"mcp__b-b__\*"/);
		assert.match(result[1], /"mcp__a-a__\*"/);
	});

	void it("warns when mcp__ entries have no codemode or tool_search entry point", () => {
		const [message, ...rest] = warnings("read,mcp__*");

		assert.equal(rest.length, 0);
		assert.match(message, /selects neither "codemode" nor "tool_search"/);
		assert.match(message, /Only MCP tools with "direct" exposure are declared/);
		assert.match(message, /need a custom tool that calls them/);
		assert.doesNotMatch(message, /no tool can reach/i);
	});

	void it("does not warn about an entry point that a pattern or a name selects", () => {
		assert.deepEqual(warnings("read,code*,mcp__*"), []);
		assert.deepEqual(warnings("read,tool_*,mcp__*"), []);
		assert.deepEqual(warnings("read,codemode,mcp__*"), []);
		assert.deepEqual(warnings("read,tool_search,mcp__pen__*"), []);
	});

	void it("warns again when deny-tools removes the only entry point", () => {
		assert.equal(warnings("read,codemode,mcp__*", "codemode").length, 1);
		assert.equal(warnings("read,code*,mcp__*", "codemode").length, 1);
		assert.deepEqual(warnings("read,codemode,tool_search,mcp__*", "codemode"), []);
	});

	// Plan section 3, B3: the warning fires only when no entry *or pattern* selects
	// `codemode` or `tool_search`, and B1 gives `*` Pi's meaning (any characters),
	// so a bare `*` selects both. B1 refuses to load built-ins for a bare `*`, so
	// that only holds while the extensions are default or `all` (README, "Implied
	// built-in extensions"); the cases below cover narrowed extensions.
	void it("does not warn about missing entry points when a bare * selects them under default extensions", () => {
		assert.deepEqual(warnings("read,*,mcp__*"), []);
		assert.deepEqual(warnings("read,**,mcp__*"), []);
		assert.deepEqual(warningsWithExtensions(undefined, "read,*,mcp__*"), []);
	});

	void it("warns for a bare * when narrowed extensions load neither codemode nor tool_search", () => {
		for (const extensions of [[], ["builtin:mcp"], ["/ext/x.ts", "builtin:mcp"]]) {
			assert.match(warningsWithExtensions(extensions, "read,*,mcp__*")[0], NO_ENTRY_POINT, extensions.join());
			assert.match(warningsWithExtensions(extensions, "read,**,mcp__*")[0], NO_ENTRY_POINT, extensions.join());
		}
	});

	void it("counts a bare * once a listed built-in provides the entry point", () => {
		assert.deepEqual(warningsWithExtensions(["builtin:mcp", "builtin:codemode"], "read,*,mcp__*"), []);
		assert.deepEqual(warningsWithExtensions(["builtin:mcp", "builtin:tool-search"], "read,*,mcp__*"), []);
	});

	void it("does not let a provider extension count when deny-tools removes its tool", () => {
		assert.match(
			warningsWithExtensions(["builtin:mcp", "builtin:codemode"], "read,*,mcp__*", "codemode")[0],
			NO_ENTRY_POINT,
		);

		// The other provider still counts.
		assert.deepEqual(
			warningsWithExtensions(["builtin:mcp", "builtin:codemode", "builtin:tool-search"], "read,*,mcp__*", "codemode"),
			[],
		);
	});

	void it("keeps an exact codemode or tool_search entry as an entry point whatever the extensions", () => {
		for (const tools of ["read,codemode,mcp__*", "read,tool_search,mcp__*"]) {
			assert.deepEqual(warningsWithExtensions(["builtin:mcp"], tools), [], tools);
			assert.deepEqual(warningsWithExtensions([], tools), [], tools);
		}
	});

	// A pattern adds no built-in, so under narrowed extensions it provides no entry point (README, "MCP names and warnings").
	void it("warns for a pattern such as code* or tool_* when narrowed extensions load no provider", () => {
		for (const tools of ["read,code*,mcp__*", "read,tool_*,mcp__*", "read,*mode,mcp__*", "read,*_search,mcp__*"]) {
			for (const extensions of [[], ["builtin:mcp"]]) {
				assert.match(
					warningsWithExtensions(extensions, tools)[0],
					NO_ENTRY_POINT,
					`${tools} with ${extensions.join()}`,
				);
			}
		}
	});

	void it("counts a pattern when the extensions are default or a listed built-in provides the tool", () => {
		assert.deepEqual(warningsWithExtensions(undefined, "read,code*,mcp__*"), []);
		assert.deepEqual(warningsWithExtensions(undefined, "read,tool_*,mcp__*"), []);
		assert.deepEqual(warningsWithExtensions(["builtin:mcp", "builtin:codemode"], "read,code*,mcp__*"), []);
		assert.deepEqual(warningsWithExtensions(["builtin:mcp", "builtin:tool-search"], "read,tool_*,mcp__*"), []);

		// The built-in must be the one for the tool the pattern matches.
		assert.match(
			warningsWithExtensions(["builtin:mcp", "builtin:tool-search"], "read,code*,mcp__*")[0],
			NO_ENTRY_POINT,
		);
	});

	void it("does not count a pattern whose only provider's tool deny-tools removes", () => {
		assert.match(
			warningsWithExtensions(["builtin:mcp", "builtin:codemode"], "read,code*,mcp__*", "codemode")[0],
			NO_ENTRY_POINT,
		);
	});

	void it("warns again when deny-tools removes the codemode and tool_search a bare * selects", () => {
		assert.equal(warnings("read,*,mcp__*", "codemode", "tool_search").length, 1);
	});

	void it("does not warn about a bare mcp entry", () => {
		assert.deepEqual(warnings("read,grep,mcp"), []);
	});

	void it("does not warn without mcp__ entries", () => {
		assert.deepEqual(warnings("read,bash,codemode"), []);
		assert.deepEqual(warnings("read,list_mcp_resources"), []);
	});

	void it("does not warn for tools values that name no tool", () => {
		assert.deepEqual(warnings(undefined), []);
		assert.deepEqual(warnings("all"), []);
		assert.deepEqual(warnings("none"), []);
	});

	void it("does not warn about an mcp__ entry that deny-tools removes", () => {
		assert.deepEqual(warnings("read,codemode,mcp__bad-name__*", "mcp__*"), []);
	});

	void it("lists hyphen warnings before the entry-point warning", () => {
		const result = warnings("read,mcp__a-b__*");

		assert.equal(result.length, 2);
		assert.match(result[0], /matches no built-in MCP tool/);
		assert.match(result[1], /selects neither/);
	});

	void it("checks hyphens in modifier form but never asks for an entry point there", () => {
		const result = warnings("+mcp__a-b__echo,-write");

		assert.equal(result.length, 1);
		assert.match(result[0], /matches no built-in MCP tool/);
		assert.deepEqual(warnings("+mcp__fake__echo"), []);
	});

	void it("claims MCP filtering only for a plain allowlist, never for +name/-name entries", () => {
		// Pi filters MCP tools only when an allowlist exists; a modifier list leaves other MCP tools alone (docs/cli.md).
		const [plain] = warnings("read,codemode,mcp__a-b__*");
		const [modifier] = warnings("+mcp__a-b__echo,-write");

		assert.match(plain, /turns on MCP filtering, so MCP tools that no other entry matches are removed/);
		assert.match(modifier, /matches no built-in MCP tool/);
		assert.match(modifier, /for example "\+?mcp__a_b__echo"/);
		assert.doesNotMatch(modifier, /filtering|removed/);
	});

	void it("returns structured warnings for callers", () => {
		const [hyphen, entryPoint] = getBuiltinToolWarnings("read,mcp__a-b__*", NO_DENY);

		assert.equal(hyphen.name, "mcp__a-b__*");
		assert.equal(hyphen.suggestion, "mcp__a_b__*");
		assert.equal(entryPoint.suggestion, "codemode");
	});
});

void describe("Pi version gate for the built-in tool policy", () => {
	void it("is off before 1.0.4, where --tools removed MCP tools", () => {
		for (const version of ["0.99.2", "1.0.3", "0.0.0", "1.0.0"]) {
			assert.equal(supportsBuiltinToolPolicy(version), false, version);
		}
	});

	void it("treats prereleases of 1.0.4 as older", () => {
		assert.equal(supportsBuiltinToolPolicy("1.0.4-rc.1"), false);
		assert.equal(supportsBuiltinToolPolicy("1.0.4-0"), false);
	});

	void it("is on from 1.0.4", () => {
		for (const version of ["1.0.4", "1.0.5", "1.1.0", "1.2.0", "1.10.0", "2.0.0", "10.0.0"]) {
			assert.equal(supportsBuiltinToolPolicy(version), true, version);
		}
	});

	void it("is on for a prerelease of a later version and for build metadata on 1.0.4", () => {
		assert.equal(supportsBuiltinToolPolicy("1.0.5-rc.1"), true);
		assert.equal(supportsBuiltinToolPolicy("1.1.0-beta"), true);
		assert.equal(supportsBuiltinToolPolicy("1.0.4+build.7"), true);
	});

	void it("throws an error that names a version it cannot read", () => {
		for (const version of ["", "dev", "1.0", "v1.2.0", "1.2.x", "1.2.0.1", "01.a.0"]) {
			const quoted = JSON.stringify(version).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

			assert.throws(() => supportsBuiltinToolPolicy(version), new RegExp(`Pi version ${quoted}:`), quoted);
		}
	});
});
