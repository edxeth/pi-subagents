import { agentTag } from "../agents/agent-tag.ts";
import type { AgentToolResult, ExtensionAPI, Theme, ToolRenderResultOptions } from "@earendil-works/pi-coding-agent";
import { Text } from "@earendil-works/pi-tui";
import { Type } from "typebox";
import { endedUnderContextPressure } from "../session/completion-reason.ts";
import { readSubagentTimeoutSidecar } from "../session/timeout-sidecar.ts";
import { type ResumeServiceRuntime, resumeSubagentSession } from "../runtime/resume-service.ts";
import { trustedAgentProjectCwd } from "../agents/project-agent-trust.ts";
import {
	formatResumedSubagentText,
	getChildMessagingRecord,
	shouldAwaitSubagentLaunch,
} from "../runtime/running-registry.ts";
import { getSubagentBatchStopMetadata, markSubagentBatchBlocking, requestSubagentBatchStop } from "../runtime/state.ts";
import { readSubagentLaunchMetadata } from "../session/launch-metadata-reader.ts";
import type { RunningSubagent, SubagentResult } from "../types.ts";
import {
	formatTaskPreview,
	getToolResultKind,
	renderSubagentCompletionText,
	toolResultRenderOptions,
} from "./message-renderers.ts";
import { type LaunchSession, shouldForceSynchronousLaunch } from "./startup-invocation.ts";
import { SUBAGENT_RESUME_TOOL_NAME, SUBAGENT_TOOL_EXPOSURE } from "./tool-names.ts";

export interface ResumeToolRuntime extends ResumeServiceRuntime {
	wireSubagentSteerBack(pi: ExtensionAPI, running: RunningSubagent, promise: Promise<SubagentResult>): void;
	getLaunchedSubagentResult(running: RunningSubagent, signal?: AbortSignal): Promise<AgentToolResult<unknown>>;
}

function assertResumeAllowed(sessionFile: string) {
	if (endedUnderContextPressure(sessionFile)) {
		throw new Error(
			"This sub-agent stopped early as instructed by its context-warning policy, and its context window is spent. " +
				"Resuming gives it no room to work. Launch a fresh sub-agent with the remaining work instead.",
		);
	}

	const timedOut = readSubagentTimeoutSidecar(sessionFile);

	if (!timedOut?.blocksResume) return;
	const limitDescription = timedOut.kind === "idle-timeout" ? "limit for time without output" : "time limit";
	throw new Error(
		`The system stopped this sub-agent because it went past its ${limitDescription}. ` +
			"Its agent file does not allow a resume after that. Start a new sub-agent with a smaller task instead.",
	);
}

function forceSynchronousResumeIfNeeded(running: RunningSubagent, session: LaunchSession) {
	if (!shouldForceSynchronousLaunch(session)) return;
	running.async = false;
	running.blocking = true;
	markSubagentBatchBlocking();
}

interface ResumeCallArgs {
	sessionFile?: string;
	name?: string;
	agent?: string;
	task?: string;
}

type ResumeRenderContext = Parameters<NonNullable<Parameters<ExtensionAPI["registerTool"]>[0]["renderCall"]>>[2];

function readResumeLaunchMetadata(sessionFile: string | undefined) {
	if (!sessionFile) return undefined;

	try {
		return readSubagentLaunchMetadata(sessionFile);
	} catch {
		return undefined;
	}
}

function resumeDisplayName(args: ResumeCallArgs, stored: ReturnType<typeof readResumeLaunchMetadata>) {
	const requested = args.name && args.name !== "Resume" ? args.name : "subagent";

	return stored?.name || requested;
}

function resumeCallIdentity(args: ResumeCallArgs) {
	const stored = readResumeLaunchMetadata(args.sessionFile);

	return {
		name: resumeDisplayName(args, stored),
		agent: stored?.agent || args.agent,
	};
}

function renderResumeCall(args: ResumeCallArgs, theme: Theme, context: ResumeRenderContext) {
	const { name, agent } = resumeCallIdentity(args);
	const agentBadge = agent ? theme.fg("dim", ` ${agentTag(agent)}`) : "";
	const text = context.lastComponent instanceof Text ? context.lastComponent : new Text("", 0, 0);
	text.setText(
		"▸ " +
			theme.fg("toolTitle", theme.bold("Resume")) +
			" " +
			theme.fg("accent", theme.bold(name)) +
			agentBadge +
			formatTaskPreview(args.task ?? "", context, theme),
	);

	return text;
}

function isTerminalResumeStatus(status: string | undefined) {
	return status === "completed" || status === "failed" || status === "cancelled";
}

function firstResultText(result: AgentToolResult<unknown>) {
	const firstContent = result.content?.[0];

	return firstContent?.type === "text" ? firstContent.text : "";
}

function renderResumeResult(
	result: AgentToolResult<unknown>,
	opts: ToolRenderResultOptions,
	theme: Theme,
	context: ResumeRenderContext,
) {
	const { status } = getToolResultKind(result);

	if (status === "started") return new Text("", 0, 0);

	if (isTerminalResumeStatus(status)) {
		return renderSubagentCompletionText(
			result,
			toolResultRenderOptions(opts, context),
			theme,
			context.lastComponent instanceof Text ? context.lastComponent : undefined,
			true,
		);
	}

	const component = context.lastComponent instanceof Text ? context.lastComponent : new Text("", 0, 0);
	component.setText(theme.fg("dim", firstResultText(result)));

	return component;
}

export function registerSubagentResumeTool(
	pi: ExtensionAPI,
	shouldRegister: (name: string) => boolean,
	runtime: ResumeToolRuntime,
) {
	if (!shouldRegister(SUBAGENT_RESUME_TOOL_NAME)) return;
	pi.registerTool({
		name: SUBAGENT_RESUME_TOOL_NAME,
		label: "Resume Subagent",
		exposure: SUBAGENT_TOOL_EXPOSURE,
		description: "Continue an earlier subagent session from its session file, optionally with a follow-up task.",
		promptSnippet:
			"Resume a subagent that was cancelled, left open, or needs follow-up with its existing context. " +
			"A task becomes its next instruction. Saved launch metadata decides whether it runs in a terminal or hidden. " +
			"Set model or thinking only to values the user named for this resume; never infer them. " +
			"If the tool returns before the subagent finishes, the report arrives later as a steer message: do not poll, and do not assume results before it appears.",
		parameters: Type.Object({
			sessionFile: Type.String({ description: "Session .jsonl path from an earlier subagent result." }),
			name: Type.Optional(
				Type.String({ description: "Fallback tab label, used when the session has no saved title." }),
			),
			task: Type.Optional(Type.String()),
			agent: Type.Optional(
				Type.String({ description: "Original agent name; used only when the session does not record one." }),
			),
			model: Type.Optional(
				Type.String({
					description:
						"Omit to keep the launch model. Format: provider/model[:thinking]. Ignored when allow-model-override: false.",
				}),
			),
			thinking: Type.Optional(
				Type.String({
					description: "Omit to keep the launch thinking level. Ignored when allow-model-override: false.",
				}),
			),
			mode: Type.Optional(
				Type.Union([Type.Literal("background"), Type.Literal("interactive")], {
					description: "Fallback only: used when the session has no saved launch mode.",
				}),
			),
		}),
		renderCall: renderResumeCall,
		renderResult: renderResumeResult,
		async execute(_toolCallId, params, signal, _onUpdate, ctx) {
			const sessionFile = params.sessionFile;

			if (!sessionFile) throw new Error("Session file is required.");
			assertResumeAllowed(sessionFile);

			const running = await resumeSubagentSession(
				{
					sessionFile,
					trustedProjectCwd: trustedAgentProjectCwd(ctx),
					task: params.task,
					name: params.name,
					agent: params.agent,
					mode: params.mode,
					model: params.model,
					thinking: params.thinking,
				},
				runtime,
			);

			if (!running.completionPromise) throw new Error("Resumed session has no completion promise to wire.");
			runtime.wireSubagentSteerBack(pi, running, running.completionPromise);

			forceSynchronousResumeIfNeeded(running, ctx);

			const shouldAwait = shouldAwaitSubagentLaunch(running);

			if (shouldAwait) {
				return runtime.getLaunchedSubagentResult(running, signal);
			}

			requestSubagentBatchStop();

			return {
				content: [
					{
						type: "text" as const,
						text: formatResumedSubagentText(running),
					},
				],
				details: {
					...getChildMessagingRecord(running),
					id: running.id,
					name: running.name,
					sessionFile: running.sessionFile,
					status: "started" as const,
					deliveryState: "detached" as const,
					async: running.async,
				},
				...getSubagentBatchStopMetadata(),
			};
		},
	});
}
