import type { ToolCallEvent } from "@earendil-works/pi-coding-agent";
import { type Static, Type } from "typebox";
import { Value } from "typebox/value";
import { stripInternalLaunchOverrides } from "../launch/launch-overrides.ts";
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

const CALL_ARGUMENTS_SCHEMA = Type.Object({
	name: Type.Optional(Type.Unknown()),
	title: Type.Optional(Type.Unknown()),
	agent: Type.Optional(Type.Unknown()),
	cwd: Type.Optional(Type.Unknown()),
	children: Type.Optional(Type.Unknown()),
	sessionFile: Type.Optional(Type.Unknown()),
});

export type CallArguments = Static<typeof CALL_ARGUMENTS_SCHEMA>;

export function readCallArguments(value: CallArguments | ToolCallEvent["input"] | undefined) {
	return (Value.Check(CALL_ARGUMENTS_SCHEMA, value) ? value : {}) satisfies CallArguments;
}

const SINGLE_CHILD_SCHEMA = Type.Object({});

// WARNING: Pi makes a batch of one from a single children object, but only after it emits the assistant message.
export function getBatchItems(args: CallArguments) {
	if (Array.isArray(args.children)) return args.children.length > 0 ? args.children : undefined;

	return Value.Check(SINGLE_CHILD_SCHEMA, args.children) ? [args.children] : undefined;
}

const TASK_TEXT_SCHEMA = Type.String();

export function readTaskText(task: string | undefined) {
	return Value.Check(TASK_TEXT_SCHEMA, task) ? task : undefined;
}

const CHILD_ONLY_FIELDS = ["name", "title"] as const;

const SHARED_LAUNCH_FIELDS = ["agent", "model", "thinking"] as const;

export function getBatchTopLevelError(input: ToolCallEvent["input"]) {
	const args = readCallArguments(input);

	if (!getBatchItems(args)) return null;
	const stray = CHILD_ONLY_FIELDS.filter((field) => args[field] !== undefined && args[field] !== null);

	if (stray.length === 0) return null;

	return `Error: with children[], the top level takes only what every child shares (${["task", ...SHARED_LAUNCH_FIELDS].join(", ")}). Move ${stray.join(", ")} into a children item.`;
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

function withSharedFields(child: Partial<SubagentParamsInput>, params: SubagentToolParams) {
	const { task: ownTask, ...rest } = child;
	const sharedTask = readTaskText(params.task);
	const sharedPart = sharedTask?.trim() ? sharedTask : undefined;
	const tasks = [sharedPart, ownTaskBeyondShared(sharedTask, ownTask)].filter((task) => task !== undefined);
	const merged: Partial<SubagentParamsInput> = { ...rest };

	for (const field of SHARED_LAUNCH_FIELDS) merged[field] ??= params[field];

	if (tasks.length > 0) merged.task = tasks.join("\n\n");

	return merged;
}

export function getRequestedChildren(params: SubagentToolParams) {
	if (!params.children?.length) return [stripInternalLaunchOverrides(params)];

	return params.children.map((child) => withSharedFields(stripInternalLaunchOverrides(child), params));
}
