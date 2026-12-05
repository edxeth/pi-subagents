import type { SessionMessageEntry } from "@earendil-works/pi-coding-agent";
import { type Static, Type } from "typebox";
import { Value } from "typebox/value";
import type { AgentDefaults } from "../agents/definitions.ts";
import { resolveSubagentBlocking } from "../launch/policy.ts";
import { resolveResumeLaunchMetadata } from "../launch/resume.ts";
import { readSubagentLaunchMetadataEntries } from "../session/launch-metadata-reader.ts";
import { getBatchTopLevelError } from "../tools/subagent-call-input.ts";
import { SUBAGENT_LAUNCH_TOOL_NAMES, SUBAGENT_RESUME_TOOL_NAME, SUBAGENT_TOOL_NAME } from "../tools/tool-names.ts";
import { markSubagentBatchBlocking, setSubagentBatchContinuation } from "./state.ts";

export type BatchMessage = SessionMessageEntry["message"];

type AgentDefaultsLoader = (agent: string | undefined, cwd: string | undefined) => AgentDefaults | null;

const TOOL_CALL_SCHEMA = Type.Object({ type: Type.Literal("toolCall"), name: Type.String() });

const LAUNCH_ARGUMENTS_SCHEMA = Type.Object({
	agent: Type.Optional(Type.Unknown()),
	cwd: Type.Optional(Type.Unknown()),
	children: Type.Optional(Type.Unknown()),
	sessionFile: Type.Optional(Type.Unknown()),
});

const STRING_SCHEMA = Type.String();

type LaunchArguments = Static<typeof LAUNCH_ARGUMENTS_SCHEMA>;

function readLaunchArguments(value: LaunchArguments | undefined) {
	return (Value.Check(LAUNCH_ARGUMENTS_SCHEMA, value) ? value : {}) satisfies LaunchArguments;
}

const SINGLE_CHILD_SCHEMA = Type.Object({});

function withSharedAgent(child: LaunchArguments, sharedAgent: LaunchArguments["agent"]) {
	return { agent: child.agent ?? sharedAgent, cwd: child.cwd } satisfies LaunchArguments;
}

function getRequestedSubagentChildren(args: LaunchArguments) {
	const children = Array.isArray(args.children)
		? args.children
		: Value.Check(SINGLE_CHILD_SCHEMA, args.children)
			? [args.children]
			: [];

	if (children.length > 0) {
		return children.map((child) => withSharedAgent(readLaunchArguments(child), args.agent));
	}

	return [args] satisfies LaunchArguments[];
}

function isBlockingChild(child: LaunchArguments, loadAgentDefaults: AgentDefaultsLoader) {
	const agent = Value.Check(STRING_SCHEMA, child.agent) ? child.agent : undefined;
	const cwd = Value.Check(STRING_SCHEMA, child.cwd) ? child.cwd : undefined;
	const defaults = agent ? loadAgentDefaults(agent, cwd) : null;

	return resolveSubagentBlocking({ agent, cwd }, defaults);
}

function isBlockingResume(args: LaunchArguments) {
	if (!Value.Check(STRING_SCHEMA, args.sessionFile)) return false;

	const entries = readSubagentLaunchMetadataEntries(args.sessionFile);
	const async = entries.at(-1)?.async ?? resolveResumeLaunchMetadata(args.sessionFile).async;

	return async === false;
}

export function classifyAssistantMessageForMixedBatch(message: BatchMessage, loadAgentDefaults: AgentDefaultsLoader) {
	if (message.role !== "assistant") return;
	const calls = message.content.filter((part) => Value.Check(TOOL_CALL_SCHEMA, part));

	setSubagentBatchContinuation(calls.some((call) => !SUBAGENT_LAUNCH_TOOL_NAMES.has(call.name)));

	for (const call of calls) {
		if (!SUBAGENT_LAUNCH_TOOL_NAMES.has(call.name)) continue;

		if (call.name === SUBAGENT_TOOL_NAME && getBatchTopLevelError(call.arguments ?? {})) continue;
		const args = readLaunchArguments(call.arguments);

		const blocking =
			call.name === SUBAGENT_TOOL_NAME
				? getRequestedSubagentChildren(args).some((child) => isBlockingChild(child, loadAgentDefaults))
				: call.name === SUBAGENT_RESUME_TOOL_NAME && isBlockingResume(args);

		if (blocking) markSubagentBatchBlocking();
	}
}
