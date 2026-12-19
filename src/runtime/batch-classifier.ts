import type { SessionMessageEntry } from "@earendil-works/pi-coding-agent";
import { type Static, Type } from "typebox";
import { Value } from "typebox/value";
import type { AgentDefaults } from "../agents/definitions.ts";
import { isInteractiveAgent, resolveSubagentBlocking } from "../launch/policy.ts";
import { resolveResumeLaunchMetadata } from "../launch/resume.ts";
import { readSubagentLaunchMetadataEntries } from "../session/launch-metadata-reader.ts";
import { getBatchTopLevelError } from "../tools/subagent-call-input.ts";
import { SUBAGENT_LAUNCH_TOOL_NAMES, SUBAGENT_RESUME_TOOL_NAME, SUBAGENT_TOOL_NAME } from "../tools/tool-names.ts";
import { markSubagentBatchBlocking, setSubagentBatchContinuation } from "./state.ts";

export type BatchMessage = SessionMessageEntry["message"];

type AgentDefaultsLoader = (agent: string | undefined, cwd: string | undefined) => AgentDefaults | null;

type RefusesInteractive = () => boolean;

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

function loadChild(child: LaunchArguments, loadAgentDefaults: AgentDefaultsLoader) {
	const agent = Value.Check(STRING_SCHEMA, child.agent) ? child.agent : undefined;
	const cwd = Value.Check(STRING_SCHEMA, child.cwd) ? child.cwd : undefined;

	return { agent, cwd, defaults: agent ? loadAgentDefaults(agent, cwd) : null };
}

// WARNING: the tool refuses a whole call when one child needs a pane it cannot get; that call must not hold the barrier.
function isBlockingLaunch(args: LaunchArguments, loadAgentDefaults: AgentDefaultsLoader, refuses: RefusesInteractive) {
	const children = getRequestedSubagentChildren(args).map((child) => loadChild(child, loadAgentDefaults));

	if (children.some(({ defaults }) => defaults && isInteractiveAgent(defaults)) && refuses()) return false;

	return children.some(({ agent, cwd, defaults }) => resolveSubagentBlocking({ agent, cwd }, defaults));
}

function isBlockingResume(args: LaunchArguments, refuses: RefusesInteractive) {
	if (!Value.Check(STRING_SCHEMA, args.sessionFile)) return false;

	const sessionFile = args.sessionFile;
	const latest = readSubagentLaunchMetadataEntries(sessionFile).at(-1);
	const stored = () => resolveResumeLaunchMetadata(sessionFile);

	if ((latest?.async ?? stored().async) !== false) return false;

	return !((latest?.mode ?? stored().mode) === "interactive" && refuses());
}

export function classifyAssistantMessageForMixedBatch(
	message: BatchMessage,
	loadAgentDefaults: AgentDefaultsLoader,
	refusesInteractive: RefusesInteractive = () => false,
) {
	if (message.role !== "assistant") return;
	const calls = message.content.filter((part) => Value.Check(TOOL_CALL_SCHEMA, part));

	setSubagentBatchContinuation(calls.some((call) => !SUBAGENT_LAUNCH_TOOL_NAMES.has(call.name)));

	for (const call of calls) {
		if (!SUBAGENT_LAUNCH_TOOL_NAMES.has(call.name)) continue;

		if (call.name === SUBAGENT_TOOL_NAME && getBatchTopLevelError(call.arguments ?? {})) continue;
		const args = readLaunchArguments(call.arguments);

		const blocking =
			call.name === SUBAGENT_TOOL_NAME
				? isBlockingLaunch(args, loadAgentDefaults, refusesInteractive)
				: call.name === SUBAGENT_RESUME_TOOL_NAME && isBlockingResume(args, refusesInteractive);

		if (blocking) markSubagentBatchBlocking();
	}
}
