import type { AgentToolResult, ExtensionAPI, Theme } from "@earendil-works/pi-coding-agent";
import { Text } from "@earendil-works/pi-tui";
import { Type } from "typebox";
import { endedUnderContextPressure } from "../session/completion-reason.ts";
import { readSubagentTimeoutSidecar } from "../session/timeout-sidecar.ts";
import { type ResumeServiceRuntime, resumeSubagentSession } from "../runtime/resume-service.ts";
import { shouldAwaitSubagentLaunch } from "../runtime/running-registry.ts";
import { getSubagentBatchStopMetadata, markSubagentBatchBlocking, requestSubagentBatchStop } from "../runtime/state.ts";
import { readSubagentLaunchMetadata } from "../session/launch-metadata-reader.ts";
import type { RunningSubagent, SubagentResult } from "../types.ts";
import { formatTaskPreview, getToolResultKind, renderSubagentCompletionText } from "./message-renderers.ts";
import { shouldForceSynchronousLaunch } from "./startup-invocation.ts";
import { SUBAGENT_RESUME_TOOL_NAME, SUBAGENT_TOOL_EXPOSURE } from "./tool-names.ts";

export interface ResumeToolRuntime extends ResumeServiceRuntime {
	wireSubagentSteerBack(pi: ExtensionAPI, running: RunningSubagent, promise: Promise<SubagentResult>): void;
	getLaunchedSubagentResult(running: RunningSubagent, signal?: AbortSignal): Promise<AgentToolResult<unknown>>;
}

function assertResumeAllowed(sessionFile: string): void {
	// The child ended on instruction from its context-warning policy, so its
	// window is spent. Resuming buys no room and only repeats the wrap-up.
	// Operators can still resume it deliberately from the /subagents overlay.
	if (endedUnderContextPressure(sessionFile)) {
		throw new Error(
			"This sub-agent stopped early as instructed by its context-warning policy, and its context window is spent. " +
				"Resuming gives it no room to work. Launch a fresh sub-agent with the remaining work instead.",
		);
	}

	// A budget kill is recoverable by default — a resume re-arms the same
	// budget, so it cannot run away again. Only an agent that opted into
	// `on-timeout: block-resume` refuses, because a second partial run of a
	// non-idempotent child is not safe to attempt.
	const timedOut = readSubagentTimeoutSidecar(sessionFile);

	if (!timedOut?.blocksResume) return;
	const limitDescription = timedOut.kind === "idle-timeout" ? "limit for time without output" : "time limit";
	throw new Error(
		`The system stopped this sub-agent because it went past its ${limitDescription}. ` +
			"Its agent file does not allow a resume after that. Start a new sub-agent with a smaller task instead.",
	);
}

function forceSynchronousResumeIfNeeded(running: RunningSubagent, hasUI: boolean): void {
	// Same rule as a fresh launch: a print/prompt-style parent has no durable
	// turn for a later steer, so a detached resume would end the turn and
	// leave the resumed child reporting to a parent that has already exited.
	if (!shouldForceSynchronousLaunch(hasUI)) return;
	running.async = false;
	running.blocking = true;
	markSubagentBatchBlocking();
}

/** The call args the resume renderers read. */
interface ResumeCallArgs {
	sessionFile?: string;
	name?: string;
	agent?: string;
	task?: string;
}

/** The render context pi hands tool renderers, derived from the tool-definition shape. */
type ResumeRenderContext = Parameters<NonNullable<Parameters<ExtensionAPI["registerTool"]>[0]["renderCall"]>>[2];

/** The stored launch metadata for a resume target; undefined when absent or unreadable. */
function readResumeLaunchMetadata(sessionFile: string | undefined) {
	if (!sessionFile) return undefined;

	try {
		return readSubagentLaunchMetadata(sessionFile);
	} catch {
		return undefined;
	}
}

/** The header handle: accepted metadata names win; without one, the requested name or "subagent". */
function resumeDisplayName(args: ResumeCallArgs, stored: ReturnType<typeof readResumeLaunchMetadata>): string {
	const requested = args.name && args.name !== "Resume" ? args.name : "subagent";

	return stored?.name || requested;
}

/** Header identity for the resume call line; an empty stored agent must not erase the caller's badge. */
function resumeCallIdentity(args: ResumeCallArgs) {
	const stored = readResumeLaunchMetadata(args.sessionFile);

	return {
		name: resumeDisplayName(args, stored),
		agent: stored?.agent || args.agent,
	};
}

/** The resume call header: arrow, title, handle, agent badge, task preview. */
function renderResumeCall(args: ResumeCallArgs, theme: Theme, context: ResumeRenderContext) {
	const { name, agent } = resumeCallIdentity(args);
	const agentBadge = agent ? theme.fg("dim", ` (${agent})`) : "";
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

/** The statuses the completion renderer owns; a started resume stays an empty placeholder. */
function isTerminalResumeStatus(status: string | undefined): boolean {
	return status === "completed" || status === "failed" || status === "cancelled";
}

/** The first content block's text; non-text content renders as no text. */
function firstResultText(result: AgentToolResult<unknown>): string {
	const firstContent = result.content?.[0];

	return firstContent?.type === "text" ? firstContent.text : "";
}

/** The resume result: empty while starting, the completion block when finished, dimmed text otherwise. */
function renderResumeResult(
	result: AgentToolResult<unknown>,
	opts: Parameters<typeof renderSubagentCompletionText>[1],
	theme: Theme,
	context: ResumeRenderContext,
) {
	const { status } = getToolResultKind(result);

	if (status === "started") return new Text("", 0, 0);

	if (isTerminalResumeStatus(status)) {
		return renderSubagentCompletionText(
			result,
			opts,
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
): void {
	if (!shouldRegister(SUBAGENT_RESUME_TOOL_NAME)) return;
	pi.registerTool({
		name: SUBAGENT_RESUME_TOOL_NAME,
		label: "Resume Subagent",
		exposure: SUBAGENT_TOOL_EXPOSURE,
		description: "Continue a previous subagent session from its session file, optionally sending a follow-up task.",
		promptSnippet:
			"Use subagent_resume when an earlier helper session was cancelled, left open, or needs follow-up work with its existing context.\n" +
			"\n" +
			"Provide sessionFile from the earlier subagent output. If you include task, it is sent as the next instruction in that resumed session.\n" +
			"\n" +
			"The resumed helper may run in a visible terminal or hidden process depending on saved metadata or the mode argument. The tool usually returns after starting it; the helper's final report appears later in this chat when it finishes. Do not invent or assume resumed-session results before that later message appears. " +
			"Leave model/thinking unset unless the user named concrete values for this resume. Do not infer them from quality, depth, urgency, safety, or cost language. " +
			"The result arrives automatically as a steer message. Do not poll for it.",
		parameters: Type.Object({
			sessionFile: Type.String({
				description: "Path to the session .jsonl file to resume",
			}),
			name: Type.Optional(
				Type.String({
					description: "Display name for the terminal tab. Default: 'Resume'",
				}),
			),
			task: Type.Optional(
				Type.String({
					description: "Optional follow-up task to send after resuming",
				}),
			),
			agent: Type.Optional(
				Type.String({
					description: "Agent name for display. Use the original agent name from the session being resumed.",
				}),
			),
			model: Type.Optional(
				Type.String({
					description:
						"Model routing/cost control only. Omit to keep the original launch model. " +
						"Set only when the user named a concrete model for this resume; do not infer it from quality, depth, urgency, safety, or cost language. " +
						"Format: provider/model[:thinking]. Ignored when allow-model-override: false.",
				}),
			),
			thinking: Type.Optional(
				Type.String({
					description:
						"Child runtime thinking level only. Omit to keep the original thinking level. " +
						"Set only when the user named a concrete thinking level for this resume; do not infer it from quality, depth, urgency, safety, or cost language. " +
						"Ignored when allow-model-override: false.",
				}),
			),
			mode: Type.Optional(
				Type.Union([Type.Literal("background"), Type.Literal("interactive")], {
					description:
						"Fallback resume mode used only when launch metadata cannot be inferred. Persisted metadata always wins when present; an explicit mode here cannot override it.",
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

			forceSynchronousResumeIfNeeded(running, ctx.hasUI);

			const shouldAwait = shouldAwaitSubagentLaunch(running);

			if (shouldAwait) {
				return runtime.getLaunchedSubagentResult(running, signal);
			}

			requestSubagentBatchStop();

			return {
				content: [
					{
						type: "text" as const,
						text: `Session "${running.name}" resumed.`,
					},
				],
				details: {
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
