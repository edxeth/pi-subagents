import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { AgentDefaults } from "../../agents/definitions.ts";
import { enforceAgentFrontmatter, shouldUseBackgroundLaunch } from "../policy.ts";
import type { SubagentLaunchContext } from "../prep.ts";
import {
	asSubagentToolResult,
	getSubagentBatchStopMetadata,
	markSubagentBatchBlocking,
	type SubagentToolResult,
} from "../../child-run/state.ts";
import { outstandingWork } from "../../child-run/outstanding-work.ts";
import {
	claimSpawnWidthSlot,
	releaseSlots,
	releaseSpawnWidthSlotOnCompletion,
	tryAcquireSlots,
} from "../spawn-width.ts";
import type { RunningSubagent, SubagentParamsInput } from "../../types.ts";
import { resolveVerifierCandidateCount } from "../../vf/criteria.ts";
import { launchVerifiedFanOut } from "../../vf/run/launch.ts";
import { applySynchronousLaunchPolicy, type SubagentToolsWarning } from "../../tools/policy.ts";
import { durableTurnEnabled } from "../../child-run/durable-turn.ts";
import { interruptOnlySignal } from "../../messaging/run-interrupt.ts";
import { isHeadlessLaunchSession } from "../../child/startup-invocation.ts";
import { buildBatchChildDetails } from "./subagent-call-input.ts";
import type { SubagentToolRuntime } from "./subagent-tools.ts";
import { worktreeFallbackWarning } from "../../worktree/lifecycle/worktree-fallback-warning.ts";

async function launchSubagentByMode(
	params: SubagentParamsInput,
	launchCtx: SubagentLaunchContext,
	runtime: SubagentToolRuntime,
	ctx: ExtensionContext,
	usesBackgroundLaunch: boolean,
) {
	const running = usesBackgroundLaunch
		? await runtime.launchBackgroundSubagent(params, launchCtx)
		: await runtime.launchSubagent(params, launchCtx);

	claimSpawnWidthSlot(running);
	const watcherAbort = new AbortController();
	running.abortController = watcherAbort;
	outstandingWork.watchCancellation(running);
	const watcherSignal = runtime.getWatcherSignal(running, watcherAbort);

	running.completionPromise = releaseSpawnWidthSlotOnCompletion(
		running,
		usesBackgroundLaunch
			? runtime.watchBackgroundSubagent(running, watcherSignal)
			: runtime.watchSubagent(running, watcherSignal),
	);

	return running;
}

function buildSubagentLaunchContext(
	toolCallId: string,
	ctx: ExtensionContext,
	pi: ExtensionAPI,
	autoExit: true | undefined,
) {
	const parentModelRef = ctx.model ? `${ctx.model.provider}/${ctx.model.id}` : undefined;

	return {
		sessionManager: ctx.sessionManager,
		cwd: ctx.cwd,
		isProjectTrusted: () => ctx.isProjectTrusted(),
		launchToolCallId: toolCallId,
		autoExit,
		modelRegistry: ctx.modelRegistry,
		parentModelRef,
		parentThinking: pi.getThinkingLevel(),
	} satisfies SubagentLaunchContext;
}

async function launchOneSubagent(
	toolCallId: string,
	params: SubagentParamsInput,
	agentDefs: AgentDefaults | null,
	ctx: ExtensionContext,
	runtime: SubagentToolRuntime,
	pi: ExtensionAPI,
) {
	const effectiveParams = enforceAgentFrontmatter(params, agentDefs);
	const usesBackgroundLaunch = shouldUseBackgroundLaunch(effectiveParams, agentDefs, ctx.hasUI);

	const forceSynchronousLaunch =
		isHeadlessLaunchSession(ctx) || (agentDefs?.llmAsVerifier === true && durableTurnEnabled(ctx.mode));

	const headlessAutoExit = applySynchronousLaunchPolicy(
		effectiveParams,
		agentDefs,
		usesBackgroundLaunch,
		forceSynchronousLaunch,
	);

	const launchCtx = buildSubagentLaunchContext(toolCallId, ctx, pi, headlessAutoExit);

	if (agentDefs?.llmAsVerifier === true) {
		const { running } = await launchVerifiedFanOut(effectiveParams, agentDefs, launchCtx, {
			slotsPreReserved: true,
		});

		return running;
	}

	return launchSubagentByMode(effectiveParams, launchCtx, runtime, ctx, usesBackgroundLaunch);
}

// WARNING: a synchronous launch outlives the operator's Escape; only a parent's interrupt stops it with the call.
export function getToolWaitSignal(running: RunningSubagent, signal: AbortSignal | undefined) {
	return running.async === false ? interruptOnlySignal(signal) : signal;
}

export interface PreparedChildLaunch {
	child: SubagentParamsInput;
	agentDefs: AgentDefaults | null;
	blocking: boolean;
	warning: SubagentToolsWarning | null;
}

function withStartedFallbacks(failure: Error, launched: readonly RunningSubagent[]) {
	const warnings = launched.flatMap((running) => worktreeFallbackWarning(running) ?? []);

	if (warnings.length > 0) failure.message = `${failure.message}\n\n${warnings.join("\n\n")}`;

	return failure;
}

function slotCostOf(entry: PreparedChildLaunch) {
	return entry.agentDefs?.llmAsVerifier === true
		? resolveVerifierCandidateCount(entry.agentDefs.llmAsVerifierCandidates)
		: 1;
}

export function preparedSlotCount(prepared: readonly PreparedChildLaunch[]) {
	return prepared.reduce((sum, entry) => sum + slotCostOf(entry), 0);
}

export async function launchPreparedChildren(
	toolCallId: string,
	prepared: PreparedChildLaunch[],
	widthLimit: number,
	ctx: ExtensionContext,
	runtime: SubagentToolRuntime,
	pi: ExtensionAPI,
	hasBlockingChild: boolean,
) {
	const slotCosts = prepared.map(slotCostOf);
	const totalSlots = slotCosts.reduce((sum, cost) => sum + cost, 0);

	if (!tryAcquireSlots(totalSlots, widthLimit)) return null;

	let unlaunchedSlots = totalSlots;
	const launched: RunningSubagent[] = [];

	try {
		if (prepared.length > 1 && hasBlockingChild) {
			markSubagentBatchBlocking();
		}

		for (let index = 0; index < prepared.length; index++) {
			const entry = prepared[index];
			// oxlint-disable-next-line no-await-in-loop -- children launch one at a time: slot accounting and the batch-blocking mark depend on the launches before them, and a failure stops the later ones.
			const running = await launchOneSubagent(toolCallId, entry.child, entry.agentDefs, ctx, runtime, pi);
			unlaunchedSlots -= slotCosts[index];
			launched.push(running);

			if (!running.completionPromise) throw new Error("Launched subagent has no completion promise to wire.");
			runtime.wireSubagentSteerBack(pi, running, running.completionPromise);
		}
	} catch (error) {
		releaseSlots(unlaunchedSlots);
		throw withStartedFallbacks(error instanceof Error ? error : new Error(String(error)), launched);
	}

	return launched;
}

export function buildBatchToolResult(
	results: SubagentToolResult[],
	prepared: PreparedChildLaunch[],
	hasBlockingChild: boolean,
	warningPrefix: string,
) {
	const texts = results
		.flatMap((result) => result.content.filter((block) => block.type === "text"))
		.map((block) => block.text);

	const joined = texts.join("\n\n");

	return asSubagentToolResult({
		content: [
			{
				type: "text",
				text: warningPrefix ? `${warningPrefix}\n\n${joined}` : joined,
			},
		],
		details: {
			status: hasBlockingChild ? "batch" : "started",
			children: results.map((result, index) => buildBatchChildDetails(result, prepared[index]?.child)),
		},
		...getSubagentBatchStopMetadata(),
	});
}
