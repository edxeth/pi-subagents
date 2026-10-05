import type { ToolCallEvent } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { Value } from "typebox/value";
import { stripInternalLaunchOverrides } from "../launch/launch-overrides.ts";
import type { SubagentToolResult } from "../runtime/state.ts";
import type { SubagentParamsInput } from "../types.ts";

type SubagentToolParams = Partial<SubagentParamsInput> & {
	children?: SubagentParamsInput[];
};

/** The launch fields SubagentParamsInput requires; every other field of it is optional. */
const LAUNCH_INPUT_SCHEMA = Type.Object({
	name: Type.String(),
	task: Type.String(),
	title: Type.String(),
	agent: Type.String(),
});

export function hasRequiredLaunchFields(params: Partial<SubagentParamsInput>): params is SubagentParamsInput {
	return Value.Check(LAUNCH_INPUT_SCHEMA, params);
}

/**
 * Every launch field a caller can put on a subagent call. The advertised tool
 * schema is narrower, but extra properties reach the hooks and the launch
 * path, so policy reads check all of them. The privileged launch overrides
 * are deliberately absent: they are stripped at the launch boundary.
 */
const SUBAGENT_CALL_INPUT_SCHEMA = Type.Object({
	name: Type.Optional(Type.String()),
	task: Type.Optional(Type.String()),
	title: Type.Optional(Type.String()),
	agent: Type.Optional(Type.String()),
	systemPrompt: Type.Optional(Type.String()),
	model: Type.Optional(Type.String()),
	thinking: Type.Optional(Type.String()),
	skills: Type.Optional(Type.String()),
	injectSkills: Type.Optional(Type.String()),
	tools: Type.Optional(Type.String()),
	cwd: Type.Optional(Type.String()),
	background: Type.Optional(Type.Boolean()),
	async: Type.Optional(Type.Boolean()),
	blocking: Type.Optional(Type.Boolean()),
});

/** The launch fields of a `tool_call` event's input, or undefined when any of them has the wrong type. */
export function readSubagentCallInput(input: ToolCallEvent["input"]): Partial<SubagentParamsInput> | undefined {
	return Value.Check(SUBAGENT_CALL_INPUT_SCHEMA, input) ? input : undefined;
}

const CHILD_NAME_SCHEMA = Type.Object({ name: Type.Optional(Type.String()) });

const OBJECT_SCHEMA = Type.Object({});

/**
 * Both the single and the batch input drop the privileged launch overrides:
 * schema validation lets extra properties through.
 */
export function getRequestedChildren(params: SubagentToolParams): Partial<SubagentParamsInput>[] {
	if (Array.isArray(params.children) && params.children.length > 0) {
		return params.children.map((child) => stripInternalLaunchOverrides(child));
	}

	return [stripInternalLaunchOverrides(params)];
}

/** Batch details for one child: the child's own result details plus the launch fields the renderer shows. */
export function buildBatchChildDetails(result: SubagentToolResult, child: SubagentParamsInput | undefined) {
	const details = Value.Check(OBJECT_SCHEMA, result.details) ? result.details : {};
	const reportedName = Value.Check(CHILD_NAME_SCHEMA, result.details) ? result.details.name : undefined;

	return {
		...details,
		task: child?.task,
		title: child?.title,
		agent: child?.agent,
		name: reportedName ?? child?.name,
	};
}
