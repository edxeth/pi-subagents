import type { SessionMessageEntry } from "@earendil-works/pi-coding-agent";
import { type Static, Type } from "typebox";
import { Value } from "typebox/value";
import type { AgentDefaults } from "../agents/definitions.ts";
import { resolveSubagentBlocking } from "../launch/policy.ts";
import { resolveResumeLaunchMetadata } from "../launch/resume.ts";
import { readSubagentLaunchMetadataEntries } from "../session/launch-metadata-reader.ts";
import { SUBAGENT_LAUNCH_TOOL_NAMES, SUBAGENT_RESUME_TOOL_NAME, SUBAGENT_TOOL_NAME } from "../tools/tool-names.ts";
import { markSubagentBatchBlocking, setSubagentBatchContinuation } from "./state.ts";

/** A message as the Pi `message_end` event delivers it. */
export type BatchMessage = SessionMessageEntry["message"];

type AgentDefaultsLoader = (agent: string | undefined, cwd: string | undefined) => AgentDefaults | null;

const TOOL_CALL_SCHEMA = Type.Object({ type: Type.Literal("toolCall"), name: Type.String() });

// Parse fields independently so a malformed cwd cannot hide a valid agent.
const LAUNCH_ARGUMENTS_SCHEMA = Type.Object({
	agent: Type.Optional(Type.Unknown()),
	cwd: Type.Optional(Type.Unknown()),
	children: Type.Optional(Type.Unknown()),
	sessionFile: Type.Optional(Type.Unknown()),
});

const STRING_SCHEMA = Type.String();

type LaunchArguments = Static<typeof LAUNCH_ARGUMENTS_SCHEMA>;

function readLaunchArguments(value: LaunchArguments | undefined): LaunchArguments {
	return Value.Check(LAUNCH_ARGUMENTS_SCHEMA, value) ? value : {};
}

/** Mirror the tool's children-array selection, including its empty-array fallback. */
function getRequestedSubagentChildren(args: LaunchArguments): LaunchArguments[] {
	if (Array.isArray(args.children) && args.children.length > 0) {
		return args.children.map((child) => readLaunchArguments(child));
	}

	return [args];
}

function isBlockingChild(child: LaunchArguments, loadAgentDefaults: AgentDefaultsLoader): boolean {
	const agent = Value.Check(STRING_SCHEMA, child.agent) ? child.agent : undefined;
	const cwd = Value.Check(STRING_SCHEMA, child.cwd) ? child.cwd : undefined;
	const defaults = agent ? loadAgentDefaults(agent, cwd) : null;

	return resolveSubagentBlocking({ agent, cwd }, defaults);
}

function isBlockingResume(args: LaunchArguments): boolean {
	if (!Value.Check(STRING_SCHEMA, args.sessionFile)) return false;

	// Resume uses the latest invocation's async flag, then the original launch
	// (including legacy parent-session records). Match that order before tools
	// run in parallel so a sync resume also holds its async siblings.
	const entries = readSubagentLaunchMetadataEntries(args.sessionFile);
	const async = entries.at(-1)?.async ?? resolveResumeLaunchMetadata(args.sessionFile).async;

	return async === false;
}

/**
 * Only sync subagent launches/resumes form a wait barrier. Other tool calls
 * leave async launches detached and let the parent process sibling results.
 * Classify the whole message before parallel tool execution, so tool order
 * cannot let an async result escape a barrier set by a later sync launch.
 */
export function classifyAssistantMessageForMixedBatch(
	message: BatchMessage,
	loadAgentDefaults: AgentDefaultsLoader,
): void {
	if (message.role !== "assistant") return;
	const calls = message.content.filter((part) => Value.Check(TOOL_CALL_SCHEMA, part));

	// Set this for every assistant batch; a later launch-only batch must regain
	// its normal turn stop. Custom messages and tool results cannot reset it.
	setSubagentBatchContinuation(calls.some((call) => !SUBAGENT_LAUNCH_TOOL_NAMES.has(call.name)));

	for (const call of calls) {
		if (!SUBAGENT_LAUNCH_TOOL_NAMES.has(call.name)) continue;
		const args = readLaunchArguments(call.arguments);

		const blocking =
			call.name === SUBAGENT_TOOL_NAME
				? getRequestedSubagentChildren(args).some((child) => isBlockingChild(child, loadAgentDefaults))
				: call.name === SUBAGENT_RESUME_TOOL_NAME && isBlockingResume(args);

		if (blocking) markSubagentBatchBlocking();
	}
}
