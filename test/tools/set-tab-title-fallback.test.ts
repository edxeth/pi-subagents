import { describe, it } from "node:test";
import { assert } from "../support/index.ts";
import { runTypeboxBlockedProbe } from "../support/typebox-block.ts";

/**
 * Drives the real set_tab_title registration and param narrowing in a child
 * process whose first-party `typebox` resolutions fail, so the tool must
 * register with the plain JSON-schema fallback and narrow its untyped params
 * at execute time. The mux import graph does resolve typebox statically, so a
 * valid title always fails later, at the mux import — which is exactly what
 * distinguishes an accepted title (any failure but the narrowing error) from a
 * rejected one (the narrowing error) without importing mux at all.
 */
const SET_TAB_TITLE_FALLBACK_PROBE = `
for (const key of Object.keys(process.env)) if (key.startsWith("PI_SUBAGENT_")) delete process.env[key];
delete process.env.TMUX;
delete process.env.PI_DENY_TOOLS;
process.env.PI_SUBAGENT_ENABLE_SET_TAB_TITLE = "1";
process.env.PI_SUBAGENT_MUX = "tmux";

const root = process.argv[2];
const registered = [];
const pi = {
	on() {},
	registerTool: (definition) => registered.push(definition),
	registerCommand() {},
};

const { registerSetTabTitleTool } = await import(new URL("src/tools/set-tab-title.ts", root));
registerSetTabTitleTool(pi);

const tool = registered[0];
async function executeError(params) {
	try {
		await tool.execute("fallback-probe", params, undefined, undefined, {});

		return null;
	} catch (error) {
		return error && error.message;
	}
}

const invalidTitleError = await executeError({ title: 7 });
const validTitleError = await executeError({ title: "Probe title" });

process.stdout.write(JSON.stringify({
	name: tool.name,
	parameters: tool.parameters,
	invalidTitleError,
	validTitleRejectedByNarrowing: /requires a string title/.test(validTitleError ?? ""),
}));
`;

const PLAIN_SET_TAB_TITLE_PARAMS = {
	type: "object",
	properties: {
		title: { type: "string", description: "New tab title (also applied to workspace/session when supported)" },
	},
	required: ["title"],
	additionalProperties: false,
};

void describe("set_tab_title without typebox", () => {
	void it("registers the plain JSON schema and narrows untyped params at execute time", async () => {
		const stdout = await runTypeboxBlockedProbe(SET_TAB_TITLE_FALLBACK_PROBE);

		assert.deepEqual(JSON.parse(stdout), {
			name: "set_tab_title",
			parameters: PLAIN_SET_TAB_TITLE_PARAMS,
			invalidTitleError: "set_tab_title requires a string title.",
			validTitleRejectedByNarrowing: false,
		});
	});
});
