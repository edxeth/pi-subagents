import type { ExtensionAPI, ToolRenderResultOptions } from "@earendil-works/pi-coding-agent";
import { type Component, Text } from "@earendil-works/pi-tui";
import { Type } from "typebox";
import type { AgentDefaults } from "../agents/definitions.ts";
import {
	getSubagentAgentRequirementError,
	resolveSubagentBlocking,
	resolveSubagentExtensions,
	shouldUseBackgroundLaunch,
} from "../launch/policy.ts";
import { addImpliedBuiltinExtensions, shouldApplyBuiltinToolPolicy } from "../launch/builtin-extensions.ts";
import type { SubagentLaunchContext } from "../launch/prep.ts";
import { parseSpawnEnv, resolveSpawnPolicy } from "../spawn/policy.ts";
import { findRunningSubagent } from "../runtime/running-registry.ts";
import { asSubagentToolResult, getCoordinatorOnlyTurnPrompt } from "../runtime/state.ts";
import { getLiveSlotCount, getSpawnWidthLimit } from "../runtime/spawn-width.ts";
import type { RunningSubagent, SubagentParamsInput, SubagentResult } from "../types.ts";

import {
	formatSubagentBatchLines,
	formatTaskPreview,
	getToolResultKind,
	renderSubagentCompletionText,
} from "./message-renderers.ts";
import {
	buildBatchToolResult,
	getToolWaitSignal,
	launchPreparedChildren,
	type PreparedChildLaunch,
} from "./subagent-batch-launch.ts";
import { getRequestedChildren, hasRequiredLaunchFields } from "./subagent-call-input.ts";
import { getBuiltinToolWarnings } from "./builtin-extension-policy.ts";
import {
	addToolModeDeniedNames,
	getBackgroundAutoExitWarning,
	getSubagentToolsError,
	getSubagentToolsWarning,
	resolveDenyTools,
	type SubagentToolsWarning,
} from "./policy.ts";
import { isOneShotPromptInvocation } from "./startup-invocation.ts";
import { registerSetTabTitleTool } from "./set-tab-title.ts";
import {
	SET_TAB_TITLE_TOOL_NAME,
	SUBAGENT_KILL_TOOL_NAME,
	SUBAGENT_TOOL_EXPOSURE,
	SUBAGENT_TOOL_NAME,
} from "./tool-names.ts";

const SUBAGENT_NAME_DESCRIPTION =
	"Required machine handle for this launch. Use lower-kebab <scope>-<role>, 2-4 words, max 32 chars, matching ^[a-z][a-z0-9]*(?:-[a-z0-9]+){1,3}$; examples: auth-scout, diff-reviewer, session-tester. Do not use Title Case, spaces, underscores, generic names, or prose.";

const SUBAGENT_TITLE_DESCRIPTION =
	"Required human title for this child session/widget. Use sentence case, 3-8 words, outcome/objective focused, and not a prompt or instruction; examples: Auth implementation map, Local diff bug review.";

/** The statuses the completion renderer owns; anything else stays an empty placeholder. */
function isTerminalSubagentStatus(status: string | undefined): boolean {
	return status === "completed" || status === "failed" || status === "cancelled";
}

/** The batch-shaped render: the shared batch lines from the child details and call args. */
function renderSubagentBatchResult(
	result: Parameters<typeof formatSubagentBatchLines>[0],
	args: Parameters<typeof formatSubagentBatchLines>[1],
	options: ToolRenderResultOptions,
	theme: Parameters<typeof formatSubagentBatchLines>[3],
	context: { lastComponent: Component | undefined },
): Component {
	const component = context.lastComponent instanceof Text ? context.lastComponent : new Text("", 0, 0);
	component.setText(`\n${formatSubagentBatchLines(result, args, options, theme).join("\n")}`);

	return component;
}

const SUBAGENT_MODEL_DESCRIPTION =
	"Model routing/cost control only. Omit unless the user named a concrete model for this launch. " +
	"Do not infer a model from quality, depth, urgency, safety, or cost language. " +
	"Never invent or upgrade models. Format: provider/model[:thinking]; copy a listed ref whole, including any `:thinking` suffix.";

const SUBAGENT_THINKING_DESCRIPTION =
	"Child runtime thinking level only. Omit unless the user named a concrete thinking level for this launch. " +
	"Do not infer thinking from quality, depth, urgency, safety, or cost language. " +
	"Use a thinking level supported by the selected model and the installed Pi version.";

export const SubagentChildParams = Type.Object({
	name: Type.String({ description: SUBAGENT_NAME_DESCRIPTION }),
	task: Type.String({
		description:
			"Task/prompt for the sub-agent. For non-trivial work, write readable Markdown: short paragraphs, bullets, or headings as appropriate. Use a one-line task only for trivial work.",
	}),
	title: Type.String({ description: SUBAGENT_TITLE_DESCRIPTION }),
	agent: Type.String({
		description:
			"Required agent definition name. Reads .pi/agents/<name>.md or ~/.pi/agent/agents/<name>.md and refuses ad-hoc unnamed subagents.",
	}),
	model: Type.Optional(Type.String({ description: SUBAGENT_MODEL_DESCRIPTION })),
	thinking: Type.Optional(Type.String({ description: SUBAGENT_THINKING_DESCRIPTION })),
});

export const SubagentParams = Type.Object({
	name: Type.Optional(Type.String({ description: SUBAGENT_NAME_DESCRIPTION })),
	task: Type.Optional(
		Type.String({
			description:
				"Task/prompt for a single sub-agent. For non-trivial work, write readable Markdown: short paragraphs, bullets, or headings as appropriate. Use a one-line task only for trivial work.",
		}),
	),
	title: Type.Optional(Type.String({ description: SUBAGENT_TITLE_DESCRIPTION })),
	agent: Type.Optional(
		Type.String({
			description: "Required agent definition name for a single subagent launch.",
		}),
	),
	model: Type.Optional(Type.String({ description: SUBAGENT_MODEL_DESCRIPTION })),
	thinking: Type.Optional(Type.String({ description: SUBAGENT_THINKING_DESCRIPTION })),
	children: Type.Optional(
		Type.Array(SubagentChildParams, {
			description:
				"Spawn multiple children in one deterministic launch. Use this instead of multiple separate subagent tool calls when a user asks for more than one agent.",
		}),
	),
});

const SubagentKillParams = Type.Object({
	id: Type.String({
		description: "Running subagent id or display name to stop",
	}),
});

type ToolResult = ReturnType<typeof asSubagentToolResult>;

export interface SubagentToolRuntime {
	loadAgentDefaults(agentName: string | undefined, cwd: string): AgentDefaults | null;
	resolveEffectiveSessionMode(params: Partial<SubagentParamsInput>, defs: AgentDefaults | null): string;
	resolveTaskSessionMode(defs: AgentDefaults): string;
	launchBackgroundSubagent(params: SubagentParamsInput, ctx: SubagentLaunchContext): Promise<RunningSubagent>;
	launchSubagent(params: SubagentParamsInput, ctx: SubagentLaunchContext): Promise<RunningSubagent>;
	watchBackgroundSubagent(running: RunningSubagent, signal: AbortSignal): Promise<SubagentResult>;
	watchSubagent(running: RunningSubagent, signal: AbortSignal): Promise<SubagentResult>;
	getWatcherSignal(running: RunningSubagent, controller: AbortController): AbortSignal;
	wireSubagentSteerBack(pi: ExtensionAPI, running: RunningSubagent, promise: Promise<SubagentResult>): void;
	startWidgetRefresh(): void;
	getLaunchedSubagentResult(running: RunningSubagent, signal?: AbortSignal): Promise<ToolResult>;
	stopRunningSubagent(running: RunningSubagent): Promise<void>;
	muxUnavailableResult(action: string): ToolResult;
}

function getSpawnWidthError(text: string): ToolResult {
	return asSubagentToolResult({
		content: [{ type: "text" as const, text }],
		details: { error: "spawn_width" },
	});
}

function getBatchWidthValidationError(count: number, limit: number): ToolResult {
	return getSpawnWidthError(
		`Error: batch of ${count} subagents exceeds the spawn width limit of ${limit}. Launch fewer children in this batch.`,
	);
}

function getSpawnWidthLimitError(limit: number): ToolResult {
	return getSpawnWidthError(
		`Spawn width limit reached (${getLiveSlotCount()}/${limit} slots busy). Wait for a running subagent to finish, or use subagent_kill to free a slot. Interactive children with auto-exit: false keep their slot until the pane closes.`,
	);
}

export function getSubagentNameError(name: string | undefined): string | null {
	const trimmed = name?.trim();

	if (!trimmed) {
		return "Error: name is required for subagent launches. Provide a lower-kebab <scope>-<role> handle like auth-scout, diff-reviewer, or session-tester.";
	}

	if (trimmed !== name) {
		return `Error: subagent name ${JSON.stringify(name)} has surrounding whitespace. Use lower-kebab <scope>-<role>, e.g. auth-scout.`;
	}

	if (trimmed.length > 32) {
		return `Error: subagent name ${JSON.stringify(name)} is too long. Use 2-4 lower-kebab words and keep it at 32 characters or fewer.`;
	}

	if (!/^[a-z][a-z0-9]*(?:-[a-z0-9]+){1,3}$/.test(trimmed)) {
		return `Error: subagent name ${JSON.stringify(name)} must be lower-kebab <scope>-<role> with 2-4 words, e.g. auth-scout, diff-reviewer, or session-tester. Do not use spaces, underscores, Title Case, or prose.`;
	}

	return null;
}

export function withToolWarning(result: ToolResult, warningPrefix: string): ToolResult {
	if (!warningPrefix) return result;

	const existingText = result.content
		.filter((block): block is { type: "text"; text: string } => block.type === "text")
		.map((block) => block.text)
		.join("\n\n");

	// Spread the original result so batch/turn-control fields like `terminate`
	// survive; only the text content is prepended with the warning.
	return asSubagentToolResult({
		...result,
		content: [{ type: "text", text: `${warningPrefix}\n\n${existingText}` }],
	});
}

/** The required-field half of the launch guard: name, then title. */
function getRequiredLaunchFieldError(params: Partial<SubagentParamsInput>): string | null {
	const nameError = getSubagentNameError(params.name);

	if (nameError) return nameError;

	if (!params.title?.trim())
		return "Error: title is required for subagent launches. Provide a short sentence-case title for the child session/widget.";

	return null;
}

/** The requirement text when the agent definition rejects the launch parameters. */
function getAgentRequirementErrorText(
	params: Partial<SubagentParamsInput>,
	agentDefs: AgentDefaults | null,
): string | null {
	const agentError = getSubagentAgentRequirementError(params, agentDefs);

	if (agentError) return agentError.content[0]?.text ?? "Agent requirement error";

	return null;
}

/** What the target agent's definition rejects: unmet launch requirements, or a `tools:` value Pi refuses. */
function getAgentDefinitionError(params: Partial<SubagentParamsInput>, agentDefs: AgentDefaults | null): string | null {
	return getAgentRequirementErrorText(params, agentDefs) ?? getSubagentToolsError(agentDefs?.tools);
}

/**
 * The MCP selection hints for a child, judged against the extensions it will load:
 * the agent's list plus the built-ins its `tools:` value implies, or every
 * built-in when `extensions:` is omitted or `all`. None when the policy is off.
 */
function getMcpSelectionWarnings(
	agentDefs: AgentDefaults | null,
	tools: string | undefined,
	denied: ReadonlySet<string>,
): SubagentToolsWarning[] {
	if (!shouldApplyBuiltinToolPolicy()) return [];
	const extensions = addImpliedBuiltinExtensions(resolveSubagentExtensions(agentDefs), tools, denied);

	return getBuiltinToolWarnings(tools, denied, extensions);
}

/**
 * One warning for the `tools:` value a child launches with: the built-in typo
 * hint first, then the MCP selection hints. The consumer shows a single message,
 * so several hints are joined line by line. The value is the agent file's:
 * `enforceAgentFrontmatter` drops a call-time `tools` before the launch plan
 * reads it, so no call-time value ever reaches the child.
 */
function getLaunchToolsWarning(agentDefs: AgentDefaults | null): SubagentToolsWarning | null {
	const tools = agentDefs?.tools;
	const denied = addToolModeDeniedNames(resolveDenyTools(agentDefs), tools);
	const typoWarning = getSubagentToolsWarning(tools);
	const builtinWarnings = getMcpSelectionWarnings(agentDefs, tools, denied);

	const warnings = typoWarning ? [typoWarning, ...builtinWarnings] : builtinWarnings;

	if (warnings.length <= 1) return warnings[0] ?? null;

	return { ...warnings[0], message: warnings.map((warning) => warning.message).join("\n") };
}

/** A child must never spawn another child of its own kind; it should do the work itself. */
function getSelfSpawnError(params: Partial<SubagentParamsInput>, currentAgent: string | undefined): string | null {
	if (params.agent && currentAgent && params.agent === currentAgent) {
		return `You are the ${currentAgent} agent — do not start another ${currentAgent}. You were spawned to do this work yourself. Complete the task directly.`;
	}

	return null;
}

/** The spawn-policy request the caller environment and target definition describe. */
function spawnPolicyRequest(params: Partial<SubagentParamsInput>, agentDefs: AgentDefaults | null) {
	const callerEnv = parseSpawnEnv(process.env);

	return {
		callerAgent: callerEnv.callerAgent,
		targetAgent: params.agent ?? "",
		callerBudget: callerEnv.callerBudget,
		callerSpawnable: callerEnv.callerSpawnable,
		targetSpawning: agentDefs?.spawning ?? false,
		targetSpawnDepth: agentDefs?.spawnDepth,
		targetSpawnWidth: agentDefs?.spawnWidth,
		targetVisibleTo: agentDefs?.visibleTo ?? ["all"],
		envDepthCeiling: callerEnv.envDepthCeiling,
		envWidthCeiling: callerEnv.envWidthCeiling,
	};
}

/** The spawn-policy verdict for this caller/target pair under the current environment. */
function getSpawnPolicyError(params: Partial<SubagentParamsInput>, agentDefs: AgentDefaults | null): string | null {
	const spawnPolicy = resolveSpawnPolicy(spawnPolicyRequest(params, agentDefs));

	if (!spawnPolicy.allowed) return `Error: ${spawnPolicy.reason ?? "Spawn policy denied this target."}`;

	return null;
}

/**
 * The first launch-blocking problem, in check order: required fields, agent
 * requirement, the agent's `tools:` shape, self-spawn, then spawn policy. Null
 * means the launch may proceed.
 */
export function getLaunchError(
	params: Partial<SubagentParamsInput>,
	agentDefs: AgentDefaults | null,
	currentAgent: string | undefined,
): string | null {
	return (
		getRequiredLaunchFieldError(params) ??
		getAgentDefinitionError(params, agentDefs) ??
		getSelfSpawnError(params, currentAgent) ??
		getSpawnPolicyError(params, agentDefs)
	);
}

function getAfterLaunchPrompt(): string {
	// The tool is registered before any extension context exists, so only the
	// argv-based one-shot check is available here. Background children are
	// `pi -p` processes, which is the case that matters.
	if (isOneShotPromptInvocation()) {
		return (
			"After launch:\n" +
			"- In this session every launch waits for the helper and returns its report as the tool result. Read the report and continue; do not redo delegated work.\n" +
			"- Ask the user only when there is a plausible next step but ownership is ambiguous.\n"
		);
	}

	return (
		"After launch:\n" +
		"- If a helper returns later, continue only with clearly independent work. Do not redo delegated work and do not claim the helper's findings before its later message appears.\n" +
		"- If no safe independent work is clear, stop your response and wait for the later helper message.\n" +
		"- Ask the user only when there is a plausible next step but ownership is ambiguous.\n" +
		"Results arrive automatically as a steer message that starts a new turn. " +
		"Do not poll, sleep-read, or check session files — the harness handles delivery.\n" +
		getCoordinatorOnlyTurnPrompt()
	);
}

export function registerSubagentCoreTools(
	pi: ExtensionAPI,
	shouldRegister: (name: string) => boolean,
	runtime: SubagentToolRuntime,
): void {
	if (shouldRegister(SUBAGENT_TOOL_NAME))
		pi.registerTool({
			name: SUBAGENT_TOOL_NAME,
			label: "Subagent",
			exposure: SUBAGENT_TOOL_EXPOSURE,
			description:
				"Launch one or more named helper agents from the subagent roster. " +
				"Agent definitions own model, tools, context, UI mode, wait behavior, and completion lifecycle; " +
				"this call chooses the agent name(s), task(s), and titles. " +
				"Model/thinking are routing controls, not quality knobs; set them only when the user named concrete values.",
			promptSnippet:
				"Subagents are separate helper processes you can launch to do work outside this chat turn.\n" +
				"\n" +
				"Use this tool when a listed agent is a clear fit for specialist, complex, or parallel work. Do small direct work yourself: quick answers, simple file reads, and tiny one-shot edits.\n" +
				"\n" +
				"Use exact agent names and behavior fields from the subagent roster when present; field meanings are defined in <subagent-rules>.\n" +
				"\n" +
				"How to call:\n" +
				"- Use exact roster names in agent fields.\n" +
				"- Always provide name and title. name is a machine handle: lower-kebab <scope>-<role>, 2-4 words, max 32 chars, e.g. auth-scout, diff-reviewer, session-tester. title is human prose: sentence case, 3-8 words, e.g. Auth implementation map.\n" +
				"- If launching one helper, pass agent/name/title/task normally.\n" +
				"- If launching multiple helpers for one user request, make one subagent call with children:[...] so all helpers start before any waiting happens.\n" +
				"- If the user names multiple agents, include each named agent exactly once. Do not substitute one agent for another.\n" +
				"- Leave model/thinking unset unless the user named concrete values. Do not infer them from quality, depth, urgency, safety, or cost language.\n" +
				"\n" +
				"Writing tasks:\n" +
				"- Translate the user's request into each helper's task; do not change the work just because of the agent name.\n" +
				"- For non-trivial work, write readable Markdown with objective, scope, relevant files/facts, constraints, and requested output.\n" +
				"- For parallel helpers, make each task non-overlapping.\n" +
				"\n" +
				getAfterLaunchPrompt(),
			parameters: SubagentParams,
			execute: async (toolCallId, params, signal, _onUpdate, ctx) => {
				const children = getRequestedChildren(params);
				const widthLimit = getSpawnWidthLimit();

				if (children.length > widthLimit) return getBatchWidthValidationError(children.length, widthLimit);
				const currentAgent = parseSpawnEnv(process.env).callerAgent ?? undefined;

				const prepared: PreparedChildLaunch[] = children.map((child) => {
					const agentDefs = runtime.loadAgentDefaults(child.agent, ctx.cwd);
					const error = getLaunchError(child, agentDefs, currentAgent);

					if (error) throw new Error(error);

					if (!hasRequiredLaunchFields(child)) {
						throw new Error("Error: task is required for subagent launches. Provide the task for the sub-agent.");
					}

					return {
						child,
						agentDefs,
						blocking: resolveSubagentBlocking(child, agentDefs),
						warning:
							getLaunchToolsWarning(agentDefs) ??
							getBackgroundAutoExitWarning(agentDefs, shouldUseBackgroundLaunch(child, agentDefs, ctx.hasUI)),
					};
				});

				const hasBlockingChild = prepared.some((entry) => entry.blocking);

				const launched = await launchPreparedChildren(
					toolCallId,
					prepared,
					widthLimit,
					ctx,
					runtime,
					pi,
					hasBlockingChild,
				);

				if (!launched) return getSpawnWidthLimitError(widthLimit);

				runtime.startWidgetRefresh();
				const warnings = prepared.map((entry) => entry.warning?.message ?? "");
				const warningPrefix = warnings.filter(Boolean).join("\n\n");

				if (launched.length === 1) {
					const result = await runtime.getLaunchedSubagentResult(launched[0], getToolWaitSignal(launched[0], signal));

					return withToolWarning(result, warningPrefix);
				}

				const results = await Promise.all(
					launched.map((running) => runtime.getLaunchedSubagentResult(running, getToolWaitSignal(running, signal))),
				);

				return buildBatchToolResult(results, prepared, hasBlockingChild, warningPrefix);
			},
			renderCall(args, theme, context) {
				const text = context.lastComponent instanceof Text ? context.lastComponent : new Text("", 0, 0);
				const children = Array.isArray(args.children) ? args.children : undefined;

				if (children?.length) {
					const lines = [
						`▸ ${theme.fg("toolTitle", theme.bold("Spawn"))} ${theme.fg("toolTitle", theme.bold(`${children.length} agents`))}`,
						"",
					];

					children.forEach((child, index) => {
						if (index > 0) lines.push("");
						const agent = child.agent ? theme.fg("dim", ` (${child.agent})`) : "";
						lines.push(`${theme.fg("accent", theme.bold(child.name ?? "subagent"))}${agent}`);
						const taskPreview = formatTaskPreview(child.task, context, theme).replace(/^\n/, "");

						if (taskPreview) lines.push(taskPreview);
					});
					text.setText(lines.join("\n"));

					return text;
				}

				const agent = args.agent ? theme.fg("dim", ` (${args.agent})`) : "";
				text.setText(
					"▸ " +
						theme.fg("toolTitle", theme.bold("Spawn")) +
						" " +
						theme.fg("accent", theme.bold(args.name ?? "subagent")) +
						agent +
						formatTaskPreview(args.task, context, theme),
				);

				return text;
			},
			renderResult(result, options, theme, context) {
				const { status, isBatch } = getToolResultKind(result);

				if (isBatch) {
					if (status !== "batch") return new Text("", 0, 0);

					return renderSubagentBatchResult(result, context.args, options, theme, context);
				}

				if (!isTerminalSubagentStatus(status)) return new Text("", 0, 0);

				return renderSubagentCompletionText(
					result,
					options,
					theme,
					context.lastComponent instanceof Text ? context.lastComponent : undefined,
					true,
				);
			},
		});

	pi.registerTool({
		name: SUBAGENT_KILL_TOOL_NAME,
		label: "Kill Subagent",
		exposure: SUBAGENT_TOOL_EXPOSURE,
		description: "Stop a running subagent by id or display name. Works for both background and interactive subagents.",
		promptSnippet:
			"Stop a running subagent by id or display name. Works for both background and interactive subagents.",
		parameters: SubagentKillParams,
		execute: async (_toolCallId, params) => {
			const match = findRunningSubagent(params.id);

			if (!match.running)
				return asSubagentToolResult({
					content: [
						{
							type: "text" as const,
							text: match.error ?? "Subagent not found.",
						},
					],
					details: { error: match.error ?? "not found" },
				});
			await runtime.stopRunningSubagent(match.running);

			return asSubagentToolResult({
				content: [
					{
						type: "text" as const,
						text: `Stopping subagent "${match.running.name}" (${match.running.id}).`,
					},
				],
				details: {
					id: match.running.id,
					name: match.running.name,
					status: "stopping",
				},
			});
		},
	});

	if (shouldRegister(SET_TAB_TITLE_TOOL_NAME)) registerSetTabTitleTool(pi);
}
