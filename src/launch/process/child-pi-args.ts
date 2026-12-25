import { getSubagentToolLaunchArgs } from "../../tools/policy.ts";
import type { SubagentParamsInput } from "../../types.ts";
import type { ResumeMode } from "../../session/session-files.ts";
import { buildAppendSystemInheritancePlan } from "../append-system.ts";
import type { CoordinatedSubagentLaunch } from "../launch-coordinator.ts";
import { resolveSubagentNoContextFiles } from "../policy.ts";
import {
	getPreparedDirectTask,
	getPreparedExtensionLaunchArgs,
	getPreparedModelArgs,
	getPreparedRoleBlock,
	getPreparedSessionLaunchArgs,
	getPreparedSkillInjection,
	isPreparedChildSpawningAllowed,
	type SubagentLaunchContext,
} from "../prep.ts";
import { writeSystemPromptArtifact, writeTaskArtifact } from "../prompt-artifacts.ts";
import { siblingRosterLine } from "../sibling-roster.ts";
import { expandSubagentTask } from "../task-expansion.ts";
import { getApprovalLaunchArgs, getFlagsLaunchArgs } from "./child-project-trust.ts";

export interface ChildTask {
	fullTask: string;
	taskArg: string;
}

interface LifecycleInstructions {
	modeHint: string;
	summaryInstruction: string;
}

const AUTO_EXIT_LIFECYCLE: LifecycleInstructions = {
	modeHint: "Complete your task autonomously.",
	summaryInstruction: "Your FINAL assistant message should summarize what you accomplished.",
};

const MANUAL_LIFECYCLE: Record<ResumeMode, LifecycleInstructions> = {
	background: {
		modeHint:
			"Manual lifecycle: do not stop after your final text. After completing the task, you MUST call the subagent_done tool unless you intentionally need the human operator to terminate this session. If operator close is required, say exactly `MANUAL CLOSE REQUIRED:` followed by the reason and wait.",
		summaryInstruction:
			"Your FINAL assistant message before calling subagent_done, or before asking for manual close, should summarize what you accomplished. After that final message, immediately call subagent_done.",
	},
	interactive: {
		modeHint:
			"Manual lifecycle: the operator must close this foreground pane when done. Stay in this pane and wait for the operator to interact with you. Do not exit on your own. The operator can interact with you at any time.",
		summaryInstruction:
			"After writing your response, stay in this pane for operator interaction. Do not exit. The operator will close the pane when finished.",
	},
};

export async function writeChildTask(
	launch: CoordinatedSubagentLaunch,
	params: SubagentParamsInput,
	ctx: SubagentLaunchContext,
) {
	const { prepared } = launch;
	const { agentDefs } = prepared;

	const expandedTask = await expandSubagentTask(params.task, {
		enabled: agentDefs?.taskExpansion === "shell",
		cwd: prepared.runtimePaths.effectiveCwd ?? ctx.cwd,
	});

	const task = `${expandedTask}${siblingRosterLine(agentDefs, params.agent, launch.envVars, prepared.denySet)}`;

	const { modeHint, summaryInstruction } = prepared.autoExit
		? AUTO_EXIT_LIFECYCLE
		: MANUAL_LIFECYCLE[launch.launchMetadata.mode];

	const instructedTask = launch.directTask
		? getPreparedDirectTask(prepared, task)
		: `${getPreparedRoleBlock(prepared)}\n\n${modeHint}\n\n${task}\n\n${summaryInstruction}`;

	const skillInjection = getPreparedSkillInjection(prepared);
	const fullTask = skillInjection ? `${skillInjection}\n\n${instructedTask}` : instructedTask;

	return { fullTask, taskArg: `@${writeTaskArtifact(params.name, fullTask, ctx)}` } satisfies ChildTask;
}

function systemPromptArgs(launch: CoordinatedSubagentLaunch, params: SubagentParamsInput, ctx: SubagentLaunchContext) {
	const { launchMetadata, prepared } = launch;
	const { mode, systemPromptMode, systemPrompt } = launchMetadata;
	const namesPromptFile = mode === "interactive" && systemPromptMode === "replace" && systemPrompt;

	return buildAppendSystemInheritancePlan(prepared.runtimePaths.effectiveAgentConfigDir, {
		...launchMetadata,
		systemPrompt: namesPromptFile ? writeSystemPromptArtifact(params.name, systemPrompt, ctx) : systemPrompt,
	}).promptArgs;
}

export function taskPromptArgs(taskArg: string, directTask: boolean) {
	return directTask ? ["", taskArg] : [taskArg];
}

export function buildChildPiArgs(
	launch: CoordinatedSubagentLaunch,
	params: SubagentParamsInput,
	ctx: SubagentLaunchContext,
	taskArg: string,
) {
	const { prepared, launchMetadata } = launch;
	const spawningTools = launchMetadata.verifierRun === undefined && isPreparedChildSpawningAllowed(prepared);

	return [
		...(launchMetadata.mode === "background" ? ["-p"] : []),
		...getPreparedSessionLaunchArgs(prepared),
		...getPreparedExtensionLaunchArgs(prepared),
		...getPreparedModelArgs(prepared),
		...(resolveSubagentNoContextFiles(prepared.agentDefs) ? ["--no-context-files"] : []),
		...systemPromptArgs(launch, params, ctx),
		...getApprovalLaunchArgs(prepared.agentDefs, launchMetadata.mode),
		...getSubagentToolLaunchArgs(prepared.effectiveTools, prepared.denySet, spawningTools),
		...launch.skillLaunchArgs,
		...getFlagsLaunchArgs(prepared.agentDefs?.flags),
		...taskPromptArgs(taskArg, launch.directTask),
	];
}
