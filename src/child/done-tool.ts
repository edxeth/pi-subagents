import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { lazyTypeboxSchemas } from "../tools/optional-dependency.ts";
import { SUBAGENT_DONE_TOOL_NAME, SUBAGENT_TOOL_EXPOSURE } from "../tools/tool-names.ts";

const doneSchemas = lazyTypeboxSchemas((Type) => ({ params: Type.Object({}) }));

export function registerDoneTool(pi: ExtensionAPI, endRun: (ctx: ExtensionContext) => { needsInput: boolean }) {
	pi.registerTool({
		name: SUBAGENT_DONE_TOOL_NAME,
		label: "Subagent Done",
		exposure: SUBAGENT_TOOL_EXPOSURE,
		description:
			"Call this tool when you have completed your task. " +
			"It will close this session and return your results to the main session. " +
			"Your LAST assistant message before calling this becomes the summary returned to the caller.",
		parameters: doneSchemas()?.schemas.params ?? { type: "object", properties: {}, additionalProperties: false },
		async execute(_toolCallId, _params, _signal, _onUpdate, ctx) {
			const ending = endRun(ctx).needsInput
				? 'Your question to your parent is still open, so this run ends as "needs input". '
				: "";

			return {
				content: [{ type: "text", text: `${ending}Shutting down subagent session.` }],
				details: {},
			};
		},
	});
}
