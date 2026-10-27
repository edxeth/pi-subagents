import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { AgentDefaults } from "../agents/definitions.ts";
import { enforceAgentFrontmatter, shouldUseBackgroundLaunch } from "../launch/policy.ts";
import type { SubagentLaunchContext } from "../launch/prep.ts";
import {
	asSubagentToolResult,
	getSubagentBatchStopMetadata,
	markSubagentBatchBlocking,
	type SubagentToolResult,
} from "../runtime/state.ts";
import { outstandingWork } from "../runtime/outstanding-work.ts";
import {
	claimSpawnWidthSlot,
	releaseSlots,
	releaseSpawnWidthSlotOnCompletion,
	tryAcquireSlots,
} from "../runtime/spawn-width.ts";
import type { RunningSubagent, SubagentParamsInput } from "../types.ts";
import { resolveVerifierCandidateCount } from "../vf/criteria.ts";
import { launchVerifiedFanOut } from "../vf/run/launch.ts";
import { applySynchronousLaunchPolicy, type SubagentToolsWarning } from "./policy.ts";
import { durableTurnEnabled } from "../runtime/durable-turn.ts";
import { shouldForceSynchronousLaunch } from "./startup-invocation.ts";
import { buildBatchChildDetails } from "./subagent-call-input.ts";
import type { SubagentToolRuntime } from "./subagent-tools.ts";
import { worktreeFallbackWarning } from "./worktree-fallback-warning.ts";

async function launchSubagentByMode(
	params: SubagentParamsInput,
	launchCtx: SubagentLaunchContext,
	runtime: SubagentToolRuntime,
	ctx: ExtensionContext,
	usesBackgroundLaunch: boolean,
): Promise<RunningSubagent> {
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
): SubagentLaunchContext {
	const parentModelRef = ctx.model ? `${ctx.model.provider}/${ctx.model.id}` : undefined;

	return {
		sessionManager: ctx.sessionManager,
		cwd: ctx.cwd,
		launchToolCallId: toolCallId,
		autoExit,
		modelRegistry: ctx.modelRegistry,
		parentModelRef,
		parentThinking: pi.getThinkingLevel(),
	};
}

async function launchOneSubagent(
	toolCallId: string,
	params: SubagentParamsInput,
	agentDefs: AgentDefaults | null,
	ctx: ExtensionContext,
	runtime: SubagentToolRuntime,
	pi: ExtensionAPI,
): Promise<RunningSubagent> {
	const effectiveParams = enforceAgentFrontmatter(params, agentDefs);
	// A session without a durable turn for async steer delivery (no UI, RPC, a
	// startup prompt, print mode with the durable turn off) waits for every
	// launch. Force blocking and record the batch as blocking too, so a stop
	// requested from frontmatter cannot attach `terminate` to the completed
	// result before the model reads the report it just waited for. A verified
	// fan-out also waits in a session with the durable turn, which does not hold
	// for it (`reportingChildren` in `src/runtime/durable-turn.ts`).
	const usesBackgroundLaunch = shouldUseBackgroundLaunch(effectiveParams, agentDefs, ctx.hasUI);

	const forceSynchronousLaunch =
		shouldForceSynchronousLaunch(ctx) || (agentDefs?.llmAsVerifier === true && durableTurnEnabled(ctx.mode));

	const headlessAutoExit = applySynchronousLaunchPolicy(
		effectiveParams,
		agentDefs,
		usesBackgroundLaunch,
		forceSynchronousLaunch,
	);

	const launchCtx = buildSubagentLaunchContext(toolCallId, ctx, pi, headlessAutoExit);

	if (agentDefs?.llmAsVerifier === true) {
		// One logical child fronts the whole fan-out: N candidates are planned
		// here and owned by a detached supervisor; no per-candidate routes are
		// ever registered in this parent.
		const { running } = await launchVerifiedFanOut(effectiveParams, agentDefs, launchCtx, {
			slotsPreReserved: true,
		});

		return running;
	}

	return launchSubagentByMode(effectiveParams, launchCtx, runtime, ctx, usesBackgroundLaunch);
}

export function getToolWaitSignal(running: RunningSubagent, signal: AbortSignal | undefined): AbortSignal | undefined {
	return running.async === false ? undefined : signal;
}

/** One child after launch validation: what to launch, with what policy and warning. */
export interface PreparedChildLaunch {
	child: SubagentParamsInput;
	agentDefs: AgentDefaults | null;
	blocking: boolean;
	warning: SubagentToolsWarning | null;
}

/**
 * A batch launch failure that also carries the fallback warnings of the
 * children that started before it: the failed tool call is the only result
 * that can tell the parent those children edit their source folders.
 */
function withStartedFallbacks(failure: Error, launched: readonly RunningSubagent[]): Error {
	const warnings = launched.flatMap((running) => worktreeFallbackWarning(running) ?? []);

	if (warnings.length > 0) failure.message = `${failure.message}\n\n${warnings.join("\n\n")}`;

	return failure;
}

/**
 * Launch every prepared child in order while holding spawn slots for the whole
 * batch: slot cost is reserved up front, released for children that never
 * launched when a launch fails, and each running child is wired for steer-back.
 * Returns null when the batch does not fit the spawn width limit.
 */
export async function launchPreparedChildren(
	toolCallId: string,
	prepared: PreparedChildLaunch[],
	widthLimit: number,
	ctx: ExtensionContext,
	runtime: SubagentToolRuntime,
	pi: ExtensionAPI,
	hasBlockingChild: boolean,
): Promise<RunningSubagent[] | null> {
	// Slot cost per child: 1 normally, N candidates for a verified
	// fan-out (SPEC: N candidates consume N spawn slots, reserved
	// atomically before any worktree creation or verifier spend).
	const slotCosts = prepared.map((entry) =>
		entry.agentDefs?.llmAsVerifier === true
			? resolveVerifierCandidateCount(entry.agentDefs.llmAsVerifierCandidates)
			: 1,
	);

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

/** Assemble the multi-child tool result: joined child text, per-child details, batch stop metadata. */
export function buildBatchToolResult(
	results: SubagentToolResult[],
	prepared: PreparedChildLaunch[],
	hasBlockingChild: boolean,
	warningPrefix: string,
): SubagentToolResult {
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
