import type { ExtensionToolContext } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { Value } from "typebox/value";
import type { ExtensionRecorder } from "./extension-recorder.ts";

type ToolCallOutcome = Awaited<ReturnType<ExtensionToolContext["executeTool"]>>;

const ToolArguments = Type.Record(Type.String(), Type.Unknown());

function outcome(id: string, name: string, text: string, isError: boolean) {
	return {
		toolCall: { type: "toolCall", id, name, arguments: {} },
		result: { content: [{ type: "text", text }], details: {} },
		isError,
	} satisfies ToolCallOutcome;
}

export function piExecuteTool(recorder: ExtensionRecorder, caller: () => string, context: () => ExtensionToolContext) {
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

export function callableTools(names: readonly string[]) {
	return names.map((name) => ({
		name,
		label: name,
		description: name,
		parameters: Type.Object({}),
		execute: async () => ({ content: [], details: undefined }),
	}));
}
