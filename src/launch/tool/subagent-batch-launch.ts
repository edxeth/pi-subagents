import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { Value } from "typebox/value";
import type { AgentDefaults } from "../../agents/definitions.ts";
import type { SubagentLaunchContext } from "../prep.ts";
import { getSubagentBatchStopMetadata, markSubagentBatchBlocking } from "../../child-run/coordinator-turn-stop.ts";
import { asSubagentToolResult, type SubagentToolResult } from "../../child-run/state.ts";
import { watchCancellation } from "../../child-run/outstanding-work.ts";
import {
	claimSpawnWidthSlot,
	releaseSlots,
	releaseSpawnWidthSlotOnCompletion,
	spawnWidthRefusal,
	tryAcquireSlots,
} from "../spawn-width.ts";
import type { RunningSubagent, SubagentParamsInput } from "../../types.ts";
import { resolveVerifierCandidateCount } from "../../vf/criteria.ts";
import { launchVerifiedFanOut } from "../../vf/run/launch.ts";
import { launchForcesAutoExit } from "../../tools/policy.ts";
import { durableTurnEnabled } from "../../child-run/durable-turn.ts";
import { interruptOnlySignal } from "../../messaging/run-interrupt.ts";
import { isHeadlessLaunchSession } from "../../child/startup-invocation.ts";
import type { SubagentToolRuntime } from "./subagent-tools.ts";
import { worktreeFallbackWarning } from "../../worktree/lifecycle/worktree-launch.ts";

export interface LaunchCall {
	toolCallId: string;
	ctx: ExtensionContext;
	pi: ExtensionAPI;
	runtime: SubagentToolRuntime;
}

export interface PreparedChildLaunch {
	child: SubagentParamsInput;
	agentDefs: AgentDefaults | null;
	background: boolean;
	warning: string | null;
}

interface LaunchedChild {
	entry: PreparedChildLaunch;
	running: RunningSubagent;
}

async function launchSubagentByMode(
	params: SubagentParamsInput,
	launchCtx: SubagentLaunchContext,
	runtime: SubagentToolRuntime,
	background: boolean,
) {
	const running = background
		? await runtime.launchBackgroundSubagent(params, launchCtx)
		: await runtime.launchSubagent(params, launchCtx);

	claimSpawnWidthSlot(running);
	const watcherAbort = new AbortController();
	running.abortController = watcherAbort;
	watchCancellation(running);

	running.completionPromise = releaseSpawnWidthSlotOnCompletion(
		running,
		background
			? runtime.watchBackgroundSubagent(running, watcherAbort.signal)
			: runtime.watchSubagent(running, watcherAbort.signal),
	);

	return running;
}

function buildSubagentLaunchContext({ toolCallId, ctx, pi }: LaunchCall, autoExit: true | undefined) {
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

export function resolveLaunchTerms(
	{ child, agentDefs, background }: Omit<PreparedChildLaunch, "warning">,
	synchronous: boolean,
) {
	const params: SubagentParamsInput = synchronous ? { ...child, async: false, blocking: true } : child;
	const forcesAutoExit = launchForcesAutoExit(background, synchronous) && agentDefs?.autoExit !== true;

	return { params, autoExit: forcesAutoExit ? (true as const) : undefined };
}

async function launchOneSubagent(call: LaunchCall, entry: PreparedChildLaunch) {
	const { ctx, runtime } = call;
	const { agentDefs } = entry;
	const verified = agentDefs?.llmAsVerifier === true;
	const synchronous = isHeadlessLaunchSession(ctx) || (verified && durableTurnEnabled(ctx.mode));

	if (synchronous) markSubagentBatchBlocking();
	const { params, autoExit } = resolveLaunchTerms(entry, synchronous);
	const launchCtx = buildSubagentLaunchContext(call, autoExit);

	if (verified) {
		const { running } = await launchVerifiedFanOut(params, agentDefs, launchCtx, { slotsPreReserved: true });

		return running;
	}

	return launchSubagentByMode(params, launchCtx, runtime, entry.background);
}

// WARNING: a synchronous launch outlives the operator's Escape; only a parent's interrupt stops it with the call.
export function getToolWaitSignal(running: RunningSubagent, signal: AbortSignal | undefined) {
	return running.async === false ? interruptOnlySignal(signal) : signal;
}

function withStartedFallbacks(failure: Error, launched: readonly LaunchedChild[]) {
	const warnings = launched.flatMap(({ running }) => worktreeFallbackWarning(running) ?? []);

	if (warnings.length > 0) failure.message = `${failure.message}\n\n${warnings.join("\n\n")}`;

	return failure;
}

function slotCostOf(entry: PreparedChildLaunch) {
	return entry.agentDefs?.llmAsVerifier === true
		? resolveVerifierCandidateCount(entry.agentDefs.llmAsVerifierCandidates)
		: 1;
}

export async function launchPreparedChildren(
	call: LaunchCall,
	prepared: readonly PreparedChildLaunch[],
	widthLimit: number,
) {
	let unlaunchedSlots = prepared.reduce((sum, entry) => sum + slotCostOf(entry), 0);

	if (!tryAcquireSlots(unlaunchedSlots, widthLimit)) return { refusal: spawnWidthRefusal(unlaunchedSlots) };
	const launched: LaunchedChild[] = [];

	try {
		if (prepared.some(({ child }) => child.blocking)) markSubagentBatchBlocking();

		for (const entry of prepared) {
			// oxlint-disable-next-line no-await-in-loop -- children launch one at a time: slot accounting and the batch-blocking mark depend on the launches before them, and a failure stops the later ones.
			const running = await launchOneSubagent(call, entry);
			unlaunchedSlots -= slotCostOf(entry);
			launched.push({ entry, running });

			if (!running.completionPromise) throw new Error("Launched subagent has no completion promise to wire.");
			call.runtime.wireSubagentSteerBack(call.pi, running, running.completionPromise);
		}
	} catch (error) {
		releaseSlots(unlaunchedSlots);
		throw withStartedFallbacks(error instanceof Error ? error : new Error(String(error)), launched);
	}

	return { launched };
}

export function withToolWarning(result: SubagentToolResult, warningPrefix: string) {
	if (!warningPrefix) return result;

	const existingText = result.content
		.filter((block) => block.type === "text")
		.map((block) => block.text)
		.join("\n\n");

	return asSubagentToolResult({
		...result,
		content: [{ type: "text", text: `${warningPrefix}\n\n${existingText}` }],
	});
}

const CHILD_NAME_SCHEMA = Type.Object({ name: Type.Optional(Type.String()) });

const OBJECT_SCHEMA = Type.Object({});

export function buildBatchChildDetails(result: SubagentToolResult, child: SubagentParamsInput) {
	const details = Value.Check(OBJECT_SCHEMA, result.details) ? result.details : {};
	const reportedName = Value.Check(CHILD_NAME_SCHEMA, result.details) ? result.details.name : undefined;

	return {
		...details,
		task: child.task,
		title: child.title,
		agent: child.agent,
		name: reportedName ?? child.name,
	};
}

export function buildBatchToolResult(
	reports: ReadonlyArray<{ child: SubagentParamsInput; result: SubagentToolResult }>,
	warningPrefix: string,
) {
	const joined = reports
		.flatMap(({ result }) => result.content.filter((block) => block.type === "text"))
		.map((block) => block.text)
		.join("\n\n");

	return withToolWarning(
		asSubagentToolResult({
			content: [{ type: "text", text: joined }],
			details: {
				status: reports.some(({ child }) => child.blocking) ? "batch" : "started",
				children: reports.map(({ child, result }) => buildBatchChildDetails(result, child)),
			},
			...getSubagentBatchStopMetadata(),
		}),
		warningPrefix,
	);
}
