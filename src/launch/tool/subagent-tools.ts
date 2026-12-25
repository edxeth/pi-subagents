import { parseSpawnEnv } from "../child-launch-env.ts";
import { agentTag } from "../../agents/agent-tag.ts";
import type { ExtensionAPI, ExtensionContext, KeybindingHints, Theme } from "@earendil-works/pi-coding-agent";
import { type Component, Text } from "@earendil-works/pi-tui";
import { Type } from "typebox";
import type { AgentDefaults } from "../../agents/definitions.ts";
import {
	enforceAgentFrontmatter,
	getSubagentAgentRequirementError,
	getHerdrAppLaunchError,
	shouldUseBackgroundLaunch,
} from "../policy.ts";
import { addImpliedBuiltinExtensions, shouldApplyBuiltinToolPolicy } from "../builtin-extensions.ts";
import { resolveSubagentExtensions } from "../extensions.ts";
import type { SubagentLaunchContext } from "../prep.ts";
import { launchSpawnPolicy } from "../spawn-policy.ts";
import type { ProjectTrustSource } from "../../agents/project-agent-trust.ts";
import { findRunningSubagent } from "../../child-run/running-registry.ts";
import { getCoordinatorOnlyTurnPrompt } from "../../child-run/coordinator-turn-stop.ts";
import { asSubagentToolResult, type SubagentToolResult } from "../../child-run/state.ts";
import { getSpawnWidthLimit } from "../spawn-width.ts";
import type { RunningSubagent, SubagentParamsInput, SubagentResult } from "../../types.ts";

import {
	formatSubagentBatchLines,
	formatTaskPreview,
	getToolResultKind,
	renderSubagentCompletionText,
} from "../../messaging/tool/completion-view.ts";
import {
	buildBatchToolResult,
	getToolWaitSignal,
	launchPreparedChildren,
	type PreparedChildLaunch,
	withToolWarning,
} from "./subagent-batch-launch.ts";
import {
	getBatchItems,
	getBatchTopLevelError,
	getRequestedChildren,
	hasRequiredLaunchFields,
	ownTaskBeyondShared,
	readTaskText,
} from "./subagent-call-input.ts";
import { getSubagentToolsError, resolveDenyTools } from "../../tools/policy.ts";
import { getToolsValueWarnings } from "../../tools/tools-value-warnings.ts";
import { hasDurableTurnInvocation, isOneShotPromptInvocation } from "../../child/startup-invocation.ts";
import { SUBAGENT_KILL_TOOL_NAME, SUBAGENT_TOOL_EXPOSURE, SUBAGENT_TOOL_NAME } from "../../tools/tool-names.ts";
import { backgroundHostFallbackWarning } from "../../child-run/background-host-note.ts";
import { worktreeFallbackWarning } from "../../worktree/lifecycle/worktree-launch.ts";

const SUBAGENT_NAME_DESCRIPTION =
	"Lower-kebab <scope>-<role> handle, 2-4 words, max 32 chars, e.g. auth-scout, diff-reviewer. Do not use generic names or prose.";

const SUBAGENT_TITLE_DESCRIPTION =
	"Human title in sentence case, 3-8 words, naming the outcome, not an instruction, e.g. Auth implementation map.";

function isTerminalSubagentStatus(status: string | undefined) {
	return status === "completed" || status === "failed" || status === "cancelled";
}

function formatAgentSuffix(agent: string | undefined, theme: Pick<Theme, "fg">) {
	return agent ? theme.fg("dim", ` ${agentTag(agent)}`) : "";
}

function renderSubagentBatchResult(
	result: Parameters<typeof formatSubagentBatchLines>[0],
	args: Parameters<typeof formatSubagentBatchLines>[1],
	context: { expanded: boolean; lastComponent: Component | undefined } & Pick<KeybindingHints, "keyHint">,
	theme: Parameters<typeof formatSubagentBatchLines>[3],
) {
	const component = context.lastComponent instanceof Text ? context.lastComponent : new Text("", 0, 0);
	const lines = formatSubagentBatchLines(result, args, context, theme);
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

export interface SubagentToolRuntime {
	loadAgentDefaults(agentName: string | undefined, trustSource: ProjectTrustSource): AgentDefaults | null;
	launchBackgroundSubagent(params: SubagentParamsInput, ctx: SubagentLaunchContext): Promise<RunningSubagent>;
	launchSubagent(params: SubagentParamsInput, ctx: SubagentLaunchContext): Promise<RunningSubagent>;
	watchBackgroundSubagent(running: RunningSubagent, signal: AbortSignal): Promise<SubagentResult>;
	watchSubagent(running: RunningSubagent, signal: AbortSignal): Promise<SubagentResult>;
	wireSubagentSteerBack(pi: ExtensionAPI, running: RunningSubagent, promise: Promise<SubagentResult>): void;
	startWidgetRefresh(): void;
	getLaunchedSubagentResult(running: RunningSubagent, signal?: AbortSignal): Promise<SubagentToolResult>;
	stopRunningSubagent(running: RunningSubagent): Promise<void>;
}

function getSpawnWidthError(text: string) {
	return asSubagentToolResult({
		content: [{ type: "text" as const, text }],
		details: { error: "spawn_width" },
	});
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

function getLaunchToolsWarning(agentDefs: AgentDefaults | null) {
	const tools = agentDefs?.tools;
	const denied = resolveDenyTools(agentDefs);

	const builtinSelection = shouldApplyBuiltinToolPolicy()
		? { denied, extensions: addImpliedBuiltinExtensions(resolveSubagentExtensions(agentDefs), tools, denied) }
		: null;

	const warnings = getToolsValueWarnings(tools, builtinSelection);

	return warnings.length > 0 ? warnings.join("\n") : null;
}

export function getBackgroundAutoExitWarning(agentDefs: AgentDefaults | null, background: boolean) {
	return background && agentDefs?.autoExit === false
		? "Warning: background launches always use auto-exit: true; auto-exit: false is ignored."
		: null;
}

function getSelfSpawnError(params: Partial<SubagentParamsInput>, currentAgent: string | undefined) {
	if (params.agent && currentAgent && params.agent === currentAgent) {
		return `You are the ${currentAgent} agent — do not start another ${currentAgent}. You were launched to do this work yourself. Complete the task directly.`;
	}

	return null;
}

function getSpawnPolicyError(params: Partial<SubagentParamsInput>, agentDefs: AgentDefaults | null) {
	const spawnPolicy = launchSpawnPolicy(params.agent ?? "", agentDefs);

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

function prepareChildLaunch(
	child: Partial<SubagentParamsInput>,
	isBatch: boolean,
	runtime: Pick<SubagentToolRuntime, "loadAgentDefaults">,
	ctx: ExtensionContext,
) {
	if (isBatch && !child.agent?.trim()) {
		throw new Error(`Error: child "${child.name}" has no agent. Give it one, or set agent once at the top level.`);
	}

	const agentDefs = runtime.loadAgentDefaults(child.agent, ctx);

	const error =
		getLaunchError(child, agentDefs, parseSpawnEnv().callerAgent ?? undefined) ??
		getHerdrAppLaunchError(child, agentDefs, ctx.hasUI);

	if (error) throw new Error(error);

	if (!hasRequiredLaunchFields(child)) {
		throw new Error(
			isBatch
				? `Error: child "${child.name}" has no task. Give it a task, or put a shared task at the top level.`
				: "Error: task is required for subagent launches. Provide the task for the sub-agent.",
		);
	}

	const enforced = enforceAgentFrontmatter(child, agentDefs);
	const background = shouldUseBackgroundLaunch(enforced, agentDefs, ctx.hasUI);

	return {
		child: enforced,
		agentDefs,
		background,
		warning: getLaunchToolsWarning(agentDefs) ?? getBackgroundAutoExitWarning(agentDefs, background),
	} satisfies PreparedChildLaunch;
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
				"Follow the roster fields in <subagents>; its <rules> define them.\n" +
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
				const widthLimit = getSpawnWidthLimit();
				const isBatch = getBatchItems(params) !== undefined;

				const prepared = getRequestedChildren(params).map((child) => prepareChildLaunch(child, isBatch, runtime, ctx));

				const outcome = await launchPreparedChildren({ toolCallId, ctx, pi, runtime }, prepared, widthLimit);

				if (outcome.launched === undefined) return getSpawnWidthError(outcome.refusal);
				const { launched } = outcome;

				runtime.startWidgetRefresh();

				const warningPrefix = launched
					.flatMap(({ entry, running }) => [
						entry.warning,
						worktreeFallbackWarning(running),
						backgroundHostFallbackWarning(running),
					])
					.filter(Boolean)
					.join("\n\n");

				const reports = await Promise.all(
					launched.map(async ({ entry, running }) => ({
						child: entry.child,
						result: await runtime.getLaunchedSubagentResult(running, getToolWaitSignal(running, signal)),
					})),
				);

				return reports.length === 1
					? withToolWarning(reports[0].result, warningPrefix)
					: buildBatchToolResult(reports, warningPrefix);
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

					const header = `▸ ${theme.fg("toolTitle", theme.bold("Launch"))} ${theme.fg("toolTitle", theme.bold(children.length === 1 ? "1 agent" : `${children.length} agents`))}`;

					if (batch.every((child) => child.ownTask === undefined)) {
						const oneAgent = batch.every((child) => child.agent === batch[0].agent);

						const names = oneAgent
							? batch.map((child) => child.name).join(", ") + formatAgentSuffix(batch[0].agent, theme)
							: batch.map((child) => child.name + formatAgentSuffix(child.agent, theme)).join(", ");

						text.setText(`${header}\n\n${names}${formatTaskPreview(sharedTask, context, theme)}`);

						return text;
					}

					const lines = [header, ""];

					const sharedPreview = formatTaskPreview(sharedTask, context, theme).replace(/^\n/, "");

					if (sharedPreview) lines.push(sharedPreview, "");

					batch.forEach((child, index) => {
						if (index > 0) lines.push("");
						lines.push(child.name + formatAgentSuffix(child.agent, theme));
						const taskPreview = formatTaskPreview(child.ownTask, context, theme).replace(/^\n/, "");

						if (taskPreview) lines.push(taskPreview);
					});
					text.setText(lines.join("\n"));

					return text;
				}

				text.setText(
					"▸ " +
						theme.fg("toolTitle", theme.bold("Launch")) +
						" " +
						theme.fg("accent", theme.bold(args.name ?? "subagent")) +
						formatAgentSuffix(args.agent, theme) +
						formatTaskPreview(args.task, context, theme),
				);

				return text;
			},
			renderResult(result, _options, theme, context) {
				const { status, isBatch } = getToolResultKind(result);

				if (isBatch) {
					if (status !== "batch") return new Text("", 0, 0);

					return renderSubagentBatchResult(result, context.args, context, theme);
				}

				if (!isTerminalSubagentStatus(status)) return new Text("", 0, 0);

				return renderSubagentCompletionText(result, context, theme);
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
