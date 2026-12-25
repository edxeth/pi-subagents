import type {
	ExtensionContext,
	MessageEndEvent,
	SessionMessageEntry,
	ToolCallEvent,
} from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { Value } from "typebox/value";
import type { AgentDefaults } from "../../agents/definitions.ts";
import type { ProjectTrustSource } from "../../agents/project-agent-trust.ts";
import { isInteractiveAgent, lacksInteractivePane, resolveSubagentBlocking } from "../policy.ts";
import { loadLaunchAgentDefaults } from "../prep.ts";
import { resolveResumeLaunchMetadata } from "../../session/session-resume.ts";
import { readSubagentLaunchMetadataEntries } from "../../session/launch-metadata-reader.ts";
import { type CallArguments, getBatchItems, getBatchTopLevelError, readCallArguments } from "./subagent-call-input.ts";
import { SUBAGENT_LAUNCH_TOOL_NAMES, SUBAGENT_RESUME_TOOL_NAME, SUBAGENT_TOOL_NAME } from "../../tools/tool-names.ts";
import {
	markSubagentBatchBlocking,
	requestSubagentBatchStop,
	setSubagentBatchContinuation,
} from "../../child-run/coordinator-turn-stop.ts";

export type BatchMessage = SessionMessageEntry["message"];

type AgentDefaultsLoader = (agent: string, cwd: string | undefined) => AgentDefaults | null;

type RefusesInteractive = () => boolean;

const TOOL_CALL_SCHEMA = Type.Object({ type: Type.Literal("toolCall"), name: Type.String() });

const STRING_SCHEMA = Type.String();

function loadChild(child: CallArguments, loadDefaults: AgentDefaultsLoader) {
	const agent = Value.Check(STRING_SCHEMA, child.agent) ? child.agent : undefined;
	const cwd = Value.Check(STRING_SCHEMA, child.cwd) ? child.cwd : undefined;

	return agent ? loadDefaults(agent, cwd) : null;
}

function loadChildren(args: CallArguments, loadDefaults: AgentDefaultsLoader) {
	const items = getBatchItems(args)?.map((item) => readCallArguments(item)) ?? [args];

	return items.map((child) => loadChild({ agent: child.agent ?? args.agent, cwd: child.cwd }, loadDefaults));
}

// WARNING: the tool refuses a whole call when one child needs a pane it cannot get; that call must not hold the barrier.
function resolveLaunchWait(children: ReadonlyArray<AgentDefaults | null>, refuses: RefusesInteractive) {
	if (children.some((defaults) => defaults && isInteractiveAgent(defaults)) && refuses()) return "refused";

	return children.some((defaults) => resolveSubagentBlocking(defaults)) ? "blocking" : "async";
}

function isBlockingResume(args: CallArguments, refuses: RefusesInteractive) {
	if (!Value.Check(STRING_SCHEMA, args.sessionFile)) return false;

	const sessionFile = args.sessionFile;
	const latest = readSubagentLaunchMetadataEntries(sessionFile).at(-1);
	const stored = () => resolveResumeLaunchMetadata(sessionFile);

	if ((latest?.async ?? stored().async) !== false) return false;

	return !(stored().mode === "interactive" && refuses());
}

export function classifySingleLaunchCall(
	input: ToolCallEvent["input"],
	loadDefaults: AgentDefaultsLoader,
	refusesInteractive: RefusesInteractive,
) {
	const args = readCallArguments(input);

	if (getBatchItems(args)) return;
	const children = loadChildren(args, loadDefaults);

	if (children.includes(null)) return;
	const wait = resolveLaunchWait(children, refusesInteractive);

	if (wait === "blocking") markSubagentBatchBlocking();
	else if (wait === "async") requestSubagentBatchStop();
}

export function classifyAssistantMessageForMixedBatch(
	message: BatchMessage,
	loadDefaults: AgentDefaultsLoader,
	refusesInteractive: RefusesInteractive = () => false,
) {
	if (message.role !== "assistant") return;
	const calls = message.content.filter((part) => Value.Check(TOOL_CALL_SCHEMA, part));

	setSubagentBatchContinuation(calls.some((call) => !SUBAGENT_LAUNCH_TOOL_NAMES.has(call.name)));

	for (const call of calls) {
		if (!SUBAGENT_LAUNCH_TOOL_NAMES.has(call.name)) continue;

		if (call.name === SUBAGENT_TOOL_NAME && getBatchTopLevelError(call.arguments ?? {})) continue;
		const args = readCallArguments(call.arguments);

		const blocking =
			call.name === SUBAGENT_TOOL_NAME
				? resolveLaunchWait(loadChildren(args, loadDefaults), refusesInteractive) === "blocking"
				: call.name === SUBAGENT_RESUME_TOOL_NAME && isBlockingResume(args, refusesInteractive);

		if (blocking) markSubagentBatchBlocking();
	}
}

type LaunchingSession = ProjectTrustSource & Pick<ExtensionContext, "hasUI">;

function agentDefaultsLoader(ctx: LaunchingSession) {
	return ((agent, cwd) => loadLaunchAgentDefaults(agent, cwd, ctx)) satisfies AgentDefaultsLoader;
}

export function classifyMixedBatchAtMessageEnd({ message }: MessageEndEvent, ctx: LaunchingSession) {
	if (!message) return;
	classifyAssistantMessageForMixedBatch(message, agentDefaultsLoader(ctx), () => lacksInteractivePane(ctx.hasUI));
}

export function classifySubagentToolCall(event: ToolCallEvent, ctx: LaunchingSession) {
	if (event.toolName !== SUBAGENT_TOOL_NAME) return;

	classifySingleLaunchCall(event.input, agentDefaultsLoader(ctx), () => lacksInteractivePane(ctx.hasUI));
}
