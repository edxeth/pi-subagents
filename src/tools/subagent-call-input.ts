import type { ToolCallEvent } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { Value } from "typebox/value";
import { stripInternalLaunchOverrides } from "../launch/launch-overrides.ts";
import type { SubagentToolResult } from "../runtime/state.ts";
import type { SubagentParamsInput } from "../types.ts";

type SubagentToolParams = Partial<SubagentParamsInput> & {
	children?: Array<Partial<SubagentParamsInput>>;
};

const LAUNCH_INPUT_SCHEMA = Type.Object({
	name: Type.String(),
	task: Type.String(),
	title: Type.String(),
	agent: Type.String(),
});

export function hasRequiredLaunchFields(params: Partial<SubagentParamsInput>): params is SubagentParamsInput {
	return Value.Check(LAUNCH_INPUT_SCHEMA, params);
}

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

export function readSubagentCallInput(input: ToolCallEvent["input"]) {
	return Value.Check(SUBAGENT_CALL_INPUT_SCHEMA, input) ? input : undefined;
}

const CHILD_NAME_SCHEMA = Type.Object({ name: Type.Optional(Type.String()) });

const OBJECT_SCHEMA = Type.Object({});

export function isBatchCall(params: SubagentToolParams) {
	return Array.isArray(params.children) && params.children.length > 0;
}

const BATCH_CALL_SCHEMA = Type.Object({
	children: Type.Array(Type.Unknown(), { minItems: 1 }),
	name: Type.Optional(Type.Unknown()),
	title: Type.Optional(Type.Unknown()),
	agent: Type.Optional(Type.Unknown()),
	model: Type.Optional(Type.Unknown()),
	thinking: Type.Optional(Type.Unknown()),
});

const TASK_TEXT_SCHEMA = Type.String();

export function readTaskText(task: string | undefined) {
	return Value.Check(TASK_TEXT_SCHEMA, task) ? task : undefined;
}

const CHILD_ONLY_FIELDS = ["name", "title", "agent", "model", "thinking"] as const;

export function getBatchTopLevelError(args: ToolCallEvent["input"]) {
	if (!Value.Check(BATCH_CALL_SCHEMA, args)) return null;
	const stray = CHILD_ONLY_FIELDS.filter((field) => args[field] !== undefined && args[field] !== null);

	if (stray.length === 0) return null;

	return `Error: with children[], the top level takes only task, which every child gets. Move ${stray.join(", ")} into a children item.`;
}

export function ownTaskBeyondShared(sharedTask: string | undefined, ownTask: string | undefined) {
	const shared = sharedTask?.trim();
	const own = ownTask?.trim();

	if (!shared || !own) return own || undefined;

	if (own === shared) return undefined;

	return own.startsWith(`${shared}\n`) ? own.slice(shared.length).trim() : own;
}

function withSharedTask(child: Partial<SubagentParamsInput>, sharedTask: string | undefined) {
	const { task: ownTask, ...rest } = child;
	const tasks = [sharedTask?.trim(), ownTaskBeyondShared(sharedTask, ownTask)].filter(Boolean);
	const merged: Partial<SubagentParamsInput> = tasks.length > 0 ? { ...rest, task: tasks.join("\n\n") } : rest;

	return merged;
}

export function getRequestedChildren(params: SubagentToolParams) {
	if (params.children && isBatchCall(params)) {
		return params.children.map((child) => withSharedTask(stripInternalLaunchOverrides(child), params.task));
	}

	return [stripInternalLaunchOverrides(params)];
}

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
