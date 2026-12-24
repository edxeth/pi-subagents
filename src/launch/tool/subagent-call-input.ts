import type { ToolCallEvent } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { Value } from "typebox/value";
import { stripInternalLaunchOverrides } from "../launch-overrides.ts";
import type { SubagentToolResult } from "../../child-run/state.ts";
import type { SubagentParamsInput } from "../../types.ts";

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
	children: Type.Union([Type.Array(Type.Unknown(), { minItems: 1 }), Type.Object({})]),
	name: Type.Optional(Type.Unknown()),
	title: Type.Optional(Type.Unknown()),
});

export function isBatchCallInput(args: ToolCallEvent["input"]) {
	return Value.Check(BATCH_CALL_SCHEMA, args);
}

const TASK_TEXT_SCHEMA = Type.String();

export function readTaskText(task: string | undefined) {
	return Value.Check(TASK_TEXT_SCHEMA, task) ? task : undefined;
}

const CHILD_ONLY_FIELDS = ["name", "title"] as const;

export function getBatchTopLevelError(args: ToolCallEvent["input"]) {
	if (!Value.Check(BATCH_CALL_SCHEMA, args)) return null;
	const stray = CHILD_ONLY_FIELDS.filter((field) => args[field] !== undefined && args[field] !== null);

	if (stray.length === 0) return null;

	return `Error: with children[], the top level takes only what every child shares (task, agent, model, thinking). Move ${stray.join(", ")} into a children item.`;
}

export function ownTaskBeyondShared(sharedTask: string | undefined, ownTask: string | undefined) {
	const own = readTaskText(ownTask);
	const shared = readTaskText(sharedTask)?.trim();

	if (own === undefined || own.trim() === "") return undefined;

	if (!shared) return own;
	const fromFirstText = own.trimStart();

	if (!fromFirstText.startsWith(shared)) return own;
	const afterShared = fromFirstText.slice(shared.length);

	if (afterShared.trim() === "") return undefined;

	return /^\r?\n/.test(afterShared) ? afterShared.replace(/^[\r\n]+/, "") : own;
}

function sharedLaunchFields(params: SubagentToolParams) {
	const shared: Partial<SubagentParamsInput> = {};

	if (params.agent !== undefined) shared.agent = params.agent;

	if (params.model !== undefined) shared.model = params.model;

	if (params.thinking !== undefined) shared.thinking = params.thinking;

	return shared;
}

function withSharedFields(child: Partial<SubagentParamsInput>, params: SubagentToolParams) {
	const { task: ownTask, ...rest } = child;
	const sharedTask = readTaskText(params.task);
	const sharedPart = sharedTask?.trim() ? sharedTask : undefined;
	const tasks = [sharedPart, ownTaskBeyondShared(sharedTask, ownTask)].filter((task) => task !== undefined);
	const merged: Partial<SubagentParamsInput> = { ...sharedLaunchFields(params), ...rest };

	if (tasks.length > 0) merged.task = tasks.join("\n\n");

	return merged;
}

export function getRequestedChildren(params: SubagentToolParams) {
	if (params.children && isBatchCall(params)) {
		return params.children.map((child) => withSharedFields(stripInternalLaunchOverrides(child), params));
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
