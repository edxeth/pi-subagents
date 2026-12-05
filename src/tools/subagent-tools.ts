import { agentTag } from "../agents/agent-tag.ts";
import type { ExtensionAPI, KeybindingHints, ToolRenderResultOptions } from "@earendil-works/pi-coding-agent";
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
import type { ProjectTrustSource } from "../agents/project-agent-trust.ts";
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
	toolResultRenderOptions,
} from "./message-renderers.ts";
import {
	buildBatchToolResult,
	getToolWaitSignal,
	launchPreparedChildren,
	type PreparedChildLaunch,
} from "./subagent-batch-launch.ts";
import {
	getBatchTopLevelError,
	getRequestedChildren,
	hasRequiredLaunchFields,
	isBatchCall,
	ownTaskBeyondShared,
	readTaskText,
} from "./subagent-call-input.ts";
import { getBuiltinToolWarnings } from "./builtin-extension-policy.ts";
import {
	addToolModeDeniedNames,
	getBackgroundAutoExitWarning,
	getSubagentToolsError,
	getSubagentToolsWarning,
	resolveDenyTools,
	type SubagentToolsWarning,
} from "./policy.ts";
import { hasDurableTurnInvocation, isOneShotPromptInvocation } from "./startup-invocation.ts";
import { SUBAGENT_KILL_TOOL_NAME, SUBAGENT_TOOL_EXPOSURE, SUBAGENT_TOOL_NAME } from "./tool-names.ts";
import { backgroundHostFallbackWarning } from "../runtime/background-host-note.ts";
import { worktreeFallbackWarning } from "./worktree-fallback-warning.ts";

const SUBAGENT_NAME_DESCRIPTION =
	"Lower-kebab <scope>-<role> handle, 2-4 words, max 32 chars, e.g. auth-scout, diff-reviewer. Do not use generic names or prose.";

const SUBAGENT_TITLE_DESCRIPTION =
	"Human title in sentence case, 3-8 words, naming the outcome, not an instruction, e.g. Auth implementation map.";

function isTerminalSubagentStatus(status: string | undefined) {
	return status === "completed" || status === "failed" || status === "cancelled";
}

function renderSubagentBatchResult(
	result: Parameters<typeof formatSubagentBatchLines>[0],
	args: Parameters<typeof formatSubagentBatchLines>[1],
	options: ToolRenderResultOptions,
	theme: Parameters<typeof formatSubagentBatchLines>[3],
	context: { lastComponent: Component | undefined } & Pick<KeybindingHints, "keyHint">,
) {
	const component = context.lastComponent instanceof Text ? context.lastComponent : new Text("", 0, 0);
	const lines = formatSubagentBatchLines(result, args, toolResultRenderOptions(options, context), theme);
	component.setText(`\n${lines.join("\n")}`);

	return component;
}

const SUBAGENT_MODEL_DESCRIPTION =
	"Omit unless the user named a model for this launch. Copy the ref whole: provider/model[:thinking]. Never invent or upgrade one.";

const SUBAGENT_THINKING_DESCRIPTION =
	"Omit unless the user named a thinking level for this launch. Use one the model and Pi support.";

export const SubagentChildParams = Type.Object({
	name: Type.String(),
	task: Type.Optional(Type.String()),
	title: Type.String(),
	agent: Type.Optional(Type.String()),
	model: Type.Optional(Type.String()),
	thinking: Type.Optional(Type.String()),
});

export const SubagentParams = Type.Object({
	name: Type.Optional(Type.String({ description: SUBAGENT_NAME_DESCRIPTION })),
	task: Type.Optional(
		Type.String({ description: "With children: the task all of them share, written once here and not in the items." }),
	),
	title: Type.Optional(Type.String({ description: SUBAGENT_TITLE_DESCRIPTION })),
	agent: Type.Optional(Type.String()),
	model: Type.Optional(Type.String({ description: SUBAGENT_MODEL_DESCRIPTION })),
	thinking: Type.Optional(Type.String({ description: SUBAGENT_THINKING_DESCRIPTION })),
	children: Type.Optional(
		Type.Array(SubagentChildParams, {
			description:
				"Several launches in one call. Each item needs name and title, and its own agent unless the top level sets one agent for all (model and thinking likewise). An item's task is optional and holds only what differs: it is added after the top-level task.",
		}),
	),
});

const SubagentKillParams = Type.Object({
	id: Type.String({ description: "Subagent id or display name." }),
});

type ToolResult = ReturnType<typeof asSubagentToolResult>;

export interface SubagentToolRuntime {
	loadAgentDefaults(agentName: string | undefined, trustSource: ProjectTrustSource): AgentDefaults | null;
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
}

function getSpawnWidthError(text: string) {
	return asSubagentToolResult({
		content: [{ type: "text" as const, text }],
		details: { error: "spawn_width" },
	});
}

function getBatchWidthValidationError(count: number, limit: number) {
	return getSpawnWidthError(
		`Error: batch of ${count} subagents exceeds the launch width limit of ${limit}. Launch fewer children in this batch.`,
	);
}

function getSpawnWidthLimitError(limit: number) {
	return getSpawnWidthError(
		`Launch width limit reached (${getLiveSlotCount()}/${limit} slots busy). Wait for a running subagent to finish, or use subagent_kill to free a slot. Interactive children with auto-exit: false keep their slot until the pane closes.`,
	);
}

export function getSubagentNameError(name: string | undefined) {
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

export function withToolWarning(result: ToolResult, warningPrefix: string) {
	if (!warningPrefix) return result;

	const existingText = result.content
		.filter((block): block is { type: "text"; text: string } => block.type === "text")
		.map((block) => block.text)
		.join("\n\n");

	return asSubagentToolResult({
		...result,
		content: [{ type: "text", text: `${warningPrefix}\n\n${existingText}` }],
	});
}

function getRequiredLaunchFieldError(params: Partial<SubagentParamsInput>) {
	const nameError = getSubagentNameError(params.name);

	if (nameError) return nameError;

	if (!params.title?.trim())
		return "Error: title is required for subagent launches. Provide a short sentence-case title for the child session/widget.";

	return null;
}

function getAgentRequirementErrorText(params: Partial<SubagentParamsInput>, agentDefs: AgentDefaults | null) {
	const agentError = getSubagentAgentRequirementError(params, agentDefs);

	if (agentError) return agentError.content[0]?.text ?? "Agent requirement error";

	return null;
}

function getAgentDefinitionError(params: Partial<SubagentParamsInput>, agentDefs: AgentDefaults | null) {
	return getAgentRequirementErrorText(params, agentDefs) ?? getSubagentToolsError(agentDefs?.tools);
}

function getMcpSelectionWarnings(
	agentDefs: AgentDefaults | null,
	tools: string | undefined,
	denied: ReadonlySet<string>,
) {
	if (!shouldApplyBuiltinToolPolicy()) return [];
	const extensions = addImpliedBuiltinExtensions(resolveSubagentExtensions(agentDefs), tools, denied);

	return getBuiltinToolWarnings(tools, denied, extensions);
}

function getLaunchToolsWarning(agentDefs: AgentDefaults | null) {
	const tools = agentDefs?.tools;
	const denied = addToolModeDeniedNames(resolveDenyTools(agentDefs), tools);
	const typoWarning = getSubagentToolsWarning(tools);
	const builtinWarnings = getMcpSelectionWarnings(agentDefs, tools, denied);

	const warnings = typoWarning ? [typoWarning, ...builtinWarnings] : builtinWarnings;

	if (warnings.length <= 1) return warnings[0] ?? null;

	return {
		...warnings[0],
		message: warnings.map((warning) => warning.message).join("\n"),
	} satisfies SubagentToolsWarning;
}

function getSelfSpawnError(params: Partial<SubagentParamsInput>, currentAgent: string | undefined) {
	if (params.agent && currentAgent && params.agent === currentAgent) {
		return `You are the ${currentAgent} agent — do not start another ${currentAgent}. You were launched to do this work yourself. Complete the task directly.`;
	}

	return null;
}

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

function getSpawnPolicyError(params: Partial<SubagentParamsInput>, agentDefs: AgentDefaults | null) {
	const spawnPolicy = resolveSpawnPolicy(spawnPolicyRequest(params, agentDefs));

	if (!spawnPolicy.allowed) return `Error: ${spawnPolicy.reason ?? "Launch policy denied this target."}`;

	return null;
}

export function getLaunchError(
	params: Partial<SubagentParamsInput>,
	agentDefs: AgentDefaults | null,
	currentAgent: string | undefined,
) {
	return (
		getRequiredLaunchFieldError(params) ??
		getAgentDefinitionError(params, agentDefs) ??
		getSelfSpawnError(params, currentAgent) ??
		getSpawnPolicyError(params, agentDefs)
	);
}

const ASK_USER_RULE = "- Ask the user only when a next step is plausible but its owner is unclear.\n";

const DURABLE_TURN_RULE =
	"- This one-shot run stays open until every subagent you launched has reported; ending your response waits for the next report.\n";

function getAfterLaunchPrompt() {
	const durableTurn = hasDurableTurnInvocation();

	if (isOneShotPromptInvocation() && !durableTurn) {
		return (
			"After launch:\n" +
			"- In this session every launch waits for the subagent and returns its report as the tool result. Read the report and continue; do not redo delegated work.\n" +
			ASK_USER_RULE
		);
	}

	return (
		"After launch:\n" +
		"- If a subagent reports later, do only clearly independent work until then; if none is clearly safe, end your response. Do not redo delegated work. Do not claim its findings before the report appears.\n" +
		"- The report arrives by itself as a steer message that starts a new turn. Do not poll, sleep, or read session files for it.\n" +
		(durableTurn ? DURABLE_TURN_RULE : "") +
		ASK_USER_RULE +
		getCoordinatorOnlyTurnPrompt()
	);
}

export function registerSubagentCoreTools(
	pi: ExtensionAPI,
	shouldRegister: (name: string) => boolean,
	runtime: SubagentToolRuntime,
) {
	if (shouldRegister(SUBAGENT_TOOL_NAME))
		pi.registerTool({
			name: SUBAGENT_TOOL_NAME,
			label: "Subagent",
			exposure: SUBAGENT_TOOL_EXPOSURE,
			description:
				"Launch subagents from agents in the subagent roster. " +
				"The agent definition sets model, tools, context, UI mode, wait behavior, and lifecycle; this call picks agent, name, title, and task. " +
				"Set model or thinking only when the user names a concrete value. " +
				"Never infer them from quality, depth, urgency, safety, or cost language.",
			promptSnippet:
				"Subagents are separate Pi processes that work outside this chat turn. " +
				"Use one when a listed agent clearly fits specialist, complex, or parallel work. " +
				"Do quick answers, simple file reads, and tiny one-shot edits yourself. " +
				"Follow the roster fields; <subagent-rules> defines them.\n" +
				"How to call:\n" +
				"- One subagent: set agent, name, title, and task.\n" +
				"- Several subagents for one request: make one call with children[], so all start before any waiting. " +
				"A task they share goes in the top-level task once.\n" +
				"- If the user names several agents, launch each named agent exactly once. Do not substitute one agent for another.\n" +
				"Writing tasks:\n" +
				"- Translate the user's request into each subagent's task; do not change the work because of the agent name.\n" +
				"- Write non-trivial tasks in Markdown with objective, scope, relevant files/facts, constraints, and requested output; use one line only for trivial work.\n" +
				"- Give parallel subagents non-overlapping tasks, unless the same work should go to several models.\n" +
				getAfterLaunchPrompt(),
			parameters: SubagentParams,
			execute: async (toolCallId, params, signal, _onUpdate, ctx) => {
				const topLevelError = getBatchTopLevelError(params);

				if (topLevelError) throw new Error(topLevelError);
				const children = getRequestedChildren(params);
				const widthLimit = getSpawnWidthLimit();

				if (children.length > widthLimit) return getBatchWidthValidationError(children.length, widthLimit);
				const currentAgent = parseSpawnEnv(process.env).callerAgent ?? undefined;

				const prepared: PreparedChildLaunch[] = children.map((child) => {
					if (isBatchCall(params) && !child.agent?.trim()) {
						throw new Error(
							`Error: child "${child.name}" has no agent. Give it one, or set agent once at the top level.`,
						);
					}

					const agentDefs = runtime.loadAgentDefaults(child.agent, ctx);
					const error = getLaunchError(child, agentDefs, currentAgent);

					if (error) throw new Error(error);

					if (!hasRequiredLaunchFields(child)) {
						throw new Error(
							isBatchCall(params)
								? `Error: child "${child.name}" has no task. Give it a task, or put a shared task at the top level.`
								: "Error: task is required for subagent launches. Provide the task for the sub-agent.",
						);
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

				const warnings = prepared.flatMap((entry, index) => [
					entry.warning?.message ?? "",
					worktreeFallbackWarning(launched[index]) ?? "",
					backgroundHostFallbackWarning(launched[index]) ?? "",
				]);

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
					const sharedTask = readTaskText(args.task);

					const batch = children.map((child) => ({
						name: theme.fg("accent", theme.bold(child.name ?? "subagent")),
						agent: child.agent ?? args.agent,
						ownTask: ownTaskBeyondShared(sharedTask, readTaskText(child.task)),
					}));

					if (batch.every((child) => child.ownTask === undefined)) {
						const tag = (agent: string | undefined) => (agent ? theme.fg("dim", ` ${agentTag(agent)}`) : "");
						const oneAgent = batch.every((child) => child.agent === batch[0].agent);

						const names = oneAgent
							? batch.map((child) => child.name).join(", ") + tag(batch[0].agent)
							: batch.map((child) => child.name + tag(child.agent)).join(", ");

						text.setText(
							`▸ ${theme.fg("toolTitle", theme.bold("Launch"))} ${names}${formatTaskPreview(sharedTask, context, theme)}`,
						);

						return text;
					}

					const lines = [
						`▸ ${theme.fg("toolTitle", theme.bold("Launch"))} ${theme.fg("toolTitle", theme.bold(children.length === 1 ? "1 agent" : `${children.length} agents`))}`,
						"",
					];

					const sharedPreview = formatTaskPreview(sharedTask, context, theme).replace(/^\n/, "");

					if (sharedPreview) lines.push(sharedPreview, "");

					batch.forEach((child, index) => {
						if (index > 0) lines.push("");
						const agent = child.agent ? theme.fg("dim", ` ${agentTag(child.agent)}`) : "";
						lines.push(`${child.name}${agent}`);
						const taskPreview = formatTaskPreview(child.ownTask, context, theme).replace(/^\n/, "");

						if (taskPreview) lines.push(taskPreview);
					});
					text.setText(lines.join("\n"));

					return text;
				}

				const agent = args.agent ? theme.fg("dim", ` ${agentTag(args.agent)}`) : "";
				text.setText(
					"▸ " +
						theme.fg("toolTitle", theme.bold("Launch")) +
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
					toolResultRenderOptions(options, context),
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
		description: "Stop a running background or interactive subagent by id or display name.",
		promptSnippet: "Stop a running subagent by id or display name.",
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
}
