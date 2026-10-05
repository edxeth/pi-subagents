import type { SessionMessageEntry } from "@earendil-works/pi-coding-agent";
import { type Static, Type } from "typebox";
import { Value } from "typebox/value";
import type { AgentDefaults } from "../agents/definitions.ts";
import { resolveSubagentBlocking } from "../launch/policy.ts";
import {
	PI_SUBAGENTS_INTERNAL_TOOL_NAMES,
	SUBAGENT_LAUNCH_TOOL_NAMES,
	SUBAGENT_RESUME_TOOL_NAME,
	SUBAGENT_TOOL_NAME,
} from "../tools/tool-names.ts";
import type { SubagentParamsInput } from "../types.ts";
import { markSubagentBatchBlocking } from "./state.ts";

/** A message as the Pi `message_end` event delivers it, including custom and bash-execution messages. */
export type BatchMessage = SessionMessageEntry["message"];

type ToolCallLike = {
	name: string;
	/** Absent or malformed arguments are read as "no launch fields", never as an error. */
	arguments?: LaunchArguments;
};

type AgentDefaultsLoader = (agent: string | undefined, cwd: string | undefined) => AgentDefaults | null;

function isCoordinatorOnlyTurnDisabled(): boolean {
	return process.env.PI_SUBAGENT_DISABLE_COORDINATOR_ONLY_TURN === "1";
}

const TOOL_CALL_SCHEMA = Type.Object({ type: Type.Literal("toolCall"), name: Type.String() });

// Each field stays `Unknown` so one malformed field never discards the others:
// a bad `cwd` must not hide a valid `agent`.
const LAUNCH_ARGUMENTS_SCHEMA = Type.Object({
	agent: Type.Optional(Type.Unknown()),
	cwd: Type.Optional(Type.Unknown()),
	async: Type.Optional(Type.Unknown()),
	children: Type.Optional(Type.Unknown()),
});

const STRING_SCHEMA = Type.String();

type LaunchArguments = Static<typeof LAUNCH_ARGUMENTS_SCHEMA>;

function readLaunchArguments(value: LaunchArguments | undefined): LaunchArguments {
	return Value.Check(LAUNCH_ARGUMENTS_SCHEMA, value) ? value : {};
}

function getToolCalls(message: BatchMessage): ToolCallLike[] {
	if (message.role !== "assistant") return [];

	const calls: ToolCallLike[] = [];

	for (const part of message.content) {
		if (!Value.Check(TOOL_CALL_SCHEMA, part)) continue;
		calls.push({ name: part.name, arguments: readLaunchArguments(part.arguments) });
	}

	return calls;
}

/**
 * Mirror getRequestedChildren in src/tools/subagent-tools.ts: when a
 * `children: [...]` array is provided, treat each entry as a separate
 * launch; otherwise the top-level params are the single launch.
 */
function getRequestedSubagentChildren(args: LaunchArguments): LaunchArguments[] {
	const children = args.children;

	if (Array.isArray(children) && children.length > 0) {
		return children.map((child) => readLaunchArguments(child));
	}

	return [args];
}

function isAsyncSubagentChildLaunch(child: LaunchArguments, loadAgentDefaults: AgentDefaultsLoader): boolean {
	const agent = Value.Check(STRING_SCHEMA, child.agent) ? child.agent : undefined;
	const cwd = Value.Check(STRING_SCHEMA, child.cwd) ? child.cwd : undefined;
	const agentDefs = agent ? loadAgentDefaults(agent, cwd) : null;

	// Unknown/missing agent: not a valid launch; existing tool_call validation
	// will surface the error. Don't classify it as a launch for our purposes.
	if (!agentDefs) return false;

	const params: Partial<SubagentParamsInput> = { agent };

	if (cwd !== undefined) params.cwd = cwd;

	return !resolveSubagentBlocking(params, agentDefs);
}

function isAsyncSubagentLaunch(call: ToolCallLike, loadAgentDefaults: AgentDefaultsLoader): boolean {
	const args = call.arguments ?? {};

	if (call.name === SUBAGENT_TOOL_NAME) {
		// A `subagent` call is async-launching if ANY of its children
		// (or its single top-level launch) resolves async. One async child
		// in the batch is enough to create the race the barrier prevents.
		for (const child of getRequestedSubagentChildren(args)) {
			if (isAsyncSubagentChildLaunch(child, loadAgentDefaults)) return true;
		}

		return false;
	}

	if (call.name === SUBAGENT_RESUME_TOOL_NAME) {
		// Resume defaults to async unless caller passed async: false.
		return args.async !== false;
	}

	return false;
}

/**
 * Inspect an assistant message's tool batch and, when it contains both an
 * async subagent launch (subagent or subagent_resume) AND a non-subagent tool,
 * mark the current subagent batch blocking so the existing await path in
 * running-registry/resume-tool returns a completed result instead of a started
 * one. This sidesteps Pi's `every()` batch-termination contract for mixed
 * batches without forging `terminate` on built-in tool results.
 *
 * No-op when PI_SUBAGENT_DISABLE_COORDINATOR_ONLY_TURN=1, matching the kill-
 * switch for the existing coordinator-only-turn behavior.
 */
/** Scan a multi-tool batch for an async subagent launch running alongside a
 * non-subagent sibling call; that pair forces the whole batch blocking. */
function scanMixedBatch(calls: ReturnType<typeof getToolCalls>, loadAgentDefaults: AgentDefaultsLoader) {
	let hasAsyncLaunch = false;
	let hasNonSubagentSibling = false;

	for (const call of calls) {
		if (SUBAGENT_LAUNCH_TOOL_NAMES.has(call.name)) {
			if (!hasAsyncLaunch && isAsyncSubagentLaunch(call, loadAgentDefaults)) {
				hasAsyncLaunch = true;
			}
		} else if (!PI_SUBAGENTS_INTERNAL_TOOL_NAMES.has(call.name)) {
			hasNonSubagentSibling = true;
		}

		if (hasAsyncLaunch && hasNonSubagentSibling) break;
	}

	return { hasAsyncLaunch, hasNonSubagentSibling };
}

export function classifyAssistantMessageForMixedBatch(
	message: BatchMessage,
	loadAgentDefaults: AgentDefaultsLoader,
): void {
	if (isCoordinatorOnlyTurnDisabled()) return;
	const calls = getToolCalls(message);

	if (calls.length < 2) return;

	const { hasAsyncLaunch, hasNonSubagentSibling } = scanMixedBatch(calls, loadAgentDefaults);

	if (hasAsyncLaunch && hasNonSubagentSibling) {
		markSubagentBatchBlocking();
	}
}
