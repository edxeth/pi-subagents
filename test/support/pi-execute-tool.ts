import type { ExtensionToolContext } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { Value } from "typebox/value";
import type { ExtensionRecorder } from "./extension-recorder.ts";

type ToolCallOutcome = Awaited<ReturnType<ExtensionToolContext["executeTool"]>>;

/** Tool arguments as Pi validates them: a JSON object. */
const ToolArguments = Type.Record(Type.String(), Type.Unknown());

/** An outcome with a text result. The fake keeps no arguments on the outcome: no test reads them. */
function outcome(id: string, name: string, text: string, isError: boolean): ToolCallOutcome {
	return {
		toolCall: { type: "toolCall", id, name, arguments: {} },
		result: { content: [{ type: "text", text }], details: {} },
		isError,
	};
}

/**
 * `ctx.executeTool` as Pi runs it for one calling tool call: the recorder's tool_call handlers first (a
 * block ends the call with its reason as an error result), then the tool's execute under the id
 * `<caller>/<n>`. A thrown error becomes an error result, as in Pi. `caller` names the calling tool call.
 */
export function piExecuteTool(
	recorder: ExtensionRecorder,
	caller: () => string,
	context: () => ExtensionToolContext,
): ExtensionToolContext["executeTool"] {
	let count = 0;

	const execute: ExtensionToolContext["executeTool"] = async (name, args, options) => {
		count += 1;
		const id = caller() + "/" + count;
		const tool = recorder.tools.get(name);

		if (!tool) return outcome(id, name, "Tool " + name + " not found", true);

		if (!Value.Check(ToolArguments, args))
			return outcome(id, name, "The arguments of " + name + " are not an object", true);

		const verdicts = await recorder.emitAndCollect(
			{ type: "tool_call", toolName: name, toolCallId: id, input: args },
			context(),
		);

		const block = verdicts.find((verdict) => verdict?.block);

		if (block) return outcome(id, name, block.reason ?? "blocked", true);

		try {
			const result = await tool.execute(id, args, options?.signal, options?.onUpdate, context());

			return { toolCall: { type: "toolCall", id, name, arguments: {} }, result, isError: result.isError === true };
		} catch (error) {
			return outcome(id, name, error instanceof Error ? error.message : String(error), true);
		}
	};

	return execute;
}

/** The tools a `ctx.executeTool` can call, by name: background_command reads only their names. */
export function callableTools(names: readonly string[]): ExtensionToolContext["tools"] {
	return names.map((name) => ({
		name,
		label: name,
		description: name,
		parameters: Type.Object({}),
		execute: async () => ({ content: [], details: undefined }),
	}));
}
