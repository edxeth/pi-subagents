import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { getPublishedRunningSubagentCount } from "../../child-run/nested-lifecycle.ts";
import { durableTurnHolding } from "../../child-run/durable-turn.ts";
import {
	type ForegroundBashCall,
	listForegroundCalls,
	type MovedCall,
	moveForegroundCall,
} from "../../child-state/foreground-bash-calls.ts";
import { type BackgroundJob, listJobs, runningJobsNotEnding, stopJob } from "../../jobs/background-jobs.ts";
import type { AnswerWaits } from "../../messaging/questions/answer-wait.ts";
import { awaitedQuestionId, openQuestion } from "../../messaging/questions/open-question.ts";
import { holdInterrupt, interruptPending } from "../../messaging/run-interrupt.ts";
import { isOneShotMode } from "../../session/one-shot-mode.ts";
import { EXEC_COMMAND_TOOL_NAME, SUBAGENT_LAUNCH_TOOL_NAMES } from "../../tools/tool-names.ts";
import type { SignOfLife } from "../child-progress-stamp.ts";
import type { LimitMessage } from "./limit-message.ts";
import type { ChildLimitsState } from "./limits-state.ts";
import { stillLimitsBeforeCancel } from "./run-activity.ts";
import {
	type IdleFacts,
	jobsMessage,
	type MovedCommand,
	movedMessage,
	type QuietJob,
	silentRequestMessage,
	stillnessMessage,
	stoppedCallMessage,
	WAKE_UPS_BEFORE_STOP,
} from "./limit-texts.ts";

const ASK_USER_TOOL_NAME = "ask_user";

const MS_PER_SECOND = 1000;

export interface IdleLimitDeps {
	pi: Pick<ExtensionAPI, "getActiveTools">;
	state: ChildLimitsState;
	idleLimitSeconds: number;
	now: () => number;
	signOfLife: SignOfLife;
	waits: Pick<AnswerWaits, "deadlineOf">;
	// WARNING: true while an idle pane closes itself once its own work ends; an idle pane without that waits for a person.
	closesWhenDone: () => boolean;
	wake: (message: LimitMessage) => void;
}

type Standing =
	| { kind: "waits" }
	| { kind: "stuck" }
	| { kind: "still" }
	| { kind: "bash"; calls: ForegroundBashCall[] }
	| { kind: "calls" }
	| { kind: "request" }
	| { kind: "jobs"; jobs: BackgroundJob[] };

const WAITS = { kind: "waits" } satisfies Standing;

const STUCK = { kind: "stuck" } satisfies Standing;

const STILL = { kind: "still" } satisfies Standing;

const CALLS = { kind: "calls" } satisfies Standing;

const REQUEST = { kind: "request" } satisfies Standing;

export function runningCalls(state: ChildLimitsState, now: number) {
	return [...state.calls.values()]
		.toSorted((a, b) => a.startedAt - b.startedAt)
		.map(({ name, args, startedAt }) => ({ name, args, ranMs: now - startedAt }));
}

// WARNING: the abort reads as the runtime's own until its settle (run-interrupt.ts), and no sign of life goes out before that settle: an abort that ends nothing must look frozen to the parent (ADR 0012).
export function abortRunForLimit(state: ChildLimitsState, ctx: ExtensionContext, message: LimitMessage, now: number) {
	holdInterrupt({ by: "limit", at: now, stopped: runningCalls(state, now), message });
	state.signsWithheld = true;
	ctx.abort();
}

function waitsForAnswer({ waits, now }: IdleLimitDeps) {
	const open = openQuestion();

	return open !== undefined && awaitedQuestionId() === open.id && now() < waits.deadlineOf(open);
}

function runsTool(state: ChildLimitsState, matches: (name: string) => boolean) {
	return [...state.calls.values()].some((call) => matches(call.name));
}

// WARNING: the order is ADR 0012's: every legitimate wait first, then the bash calls, then other calls, then the model request, then jobs.
function standingOf(deps: IdleLimitDeps, ctx: ExtensionContext) {
	const { state } = deps;
	const held = durableTurnHolding();
	const parked = held || !state.inRun;

	if (state.promptOpen || runsTool(state, (name) => name === ASK_USER_TOOL_NAME)) return WAITS;

	if (waitsForAnswer(deps)) return WAITS;

	// WARNING: before the run and the subagents: Pi also compacts before a run starts and between runs.
	if (state.phase === "compacting") return interruptPending() ? STUCK : STILL;

	if (getPublishedRunningSubagentCount() > 0) {
		if (parked || runsTool(state, (name) => SUBAGENT_LAUNCH_TOOL_NAMES.has(name))) return WAITS;
	}

	if (interruptPending()) return STUCK;

	if (!parked) {
		if (ctx.isIdle()) return STILL;
		const calls = listForegroundCalls();

		if (calls.length > 0) return { kind: "bash", calls } satisfies Standing;

		if (state.calls.size > 0) return CALLS;

		const requesting = state.phase === "waiting-model" || state.phase === "streaming";

		return requesting ? REQUEST : STILL;
	}

	const jobs = runningJobsNotEnding();
	const oneShot = isOneShotMode(ctx.mode);

	if (jobs.length > 0 && (held || (!oneShot && deps.closesWhenDone())))
		return { kind: "jobs", jobs } satisfies Standing;

	return held || oneShot || !ctx.isIdle() ? STILL : WAITS;
}

function movedCommand(call: ForegroundBashCall, quietSince: number, moved: MovedCall, facts: IdleFacts, now: number) {
	const silentMs = now - quietSince;
	const job = listJobs().find((each) => each.id === moved.jobId);

	return {
		command: call.command,
		silentMs: silentMs < facts.limitMs ? undefined : silentMs,
		ranMs: moved.ranMs,
		jobId: moved.jobId,
		logPath: moved.logPath,
		nested: moved.nested,
		timeLimitMs: job?.timeLimitMs,
	} satisfies MovedCommand;
}

export function createIdleLimit(deps: IdleLimitDeps) {
	const { state, signOfLife, now } = deps;
	const limitMs = deps.idleLimitSeconds * MS_PER_SECOND;

	const factsNow = (ctx: ExtensionContext) =>
		({
			limitMs,
			execCommand: deps.pi.getActiveTools().includes(EXEC_COMMAND_TOOL_NAME),
			wakesForJobs: isOneShotMode(ctx.mode) || deps.closesWhenDone(),
		}) satisfies IdleFacts;

	function silenceOfCalls() {
		const latest = Math.max(...[...state.calls.values()].map((call) => call.outputAt ?? call.startedAt));

		const silentMs = now() - latest;

		return silentMs < limitMs ? undefined : silentMs;
	}

	function stopCalls(ctx: ExtensionContext, unmoved: { command: string; reason: string }[], moved: MovedCommand[]) {
		const at = now();
		const silentMs = state.calls.size > 0 ? silenceOfCalls() : limitMs;

		const message = stoppedCallMessage(runningCalls(state, at), silentMs, unmoved, moved, factsNow(ctx));

		abortRunForLimit(state, ctx, message, at);
	}

	async function moveCalls(ctx: ExtensionContext, calls: ForegroundBashCall[]) {
		const at = now();
		const facts = factsNow(ctx);
		const moved: MovedCommand[] = [];
		const unmoved: { command: string; reason: string }[] = [];

		await Promise.all(
			calls.map(async (call) => {
				const tracked = state.calls.get(call.callId);
				const outputAt = tracked?.outputAt;
				// WARNING: measure from the limits' own record of the call: the bash wrapper notes its start a moment later, and a silent command would read as one that still prints.
				const quietSince = outputAt ?? tracked?.startedAt ?? call.startedAt;

				const outcome = await moveForegroundCall({
					callId: call.callId,
					runId: call.runId,
					invocation: call.invocation,
					actor: { by: "runtime", idleLimitSeconds: deps.idleLimitSeconds },
				});

				if (outcome.moved) {
					// WARNING: the job goes on with the command's count (ADR 0012 counts per command): moving it is its first wake-up.
					state.jobs.set(outcome.jobId, { count: 1, outputAt });
					moved.push(movedCommand(call, quietSince, outcome, facts, at));

					return;
				}

				const stillRuns = listForegroundCalls().some((each) => each.invocation === call.invocation);

				if (stillRuns) unmoved.push({ command: call.command, reason: outcome.reason });
			}),
		);

		if (unmoved.length > 0 && !interruptPending() && !ctx.isIdle()) {
			stopCalls(ctx, unmoved, moved);

			return;
		}

		if (moved.length === 0) return;
		deps.wake(movedMessage(moved, facts));
		signOfLife.sign();
	}

	function stopRequest(ctx: ExtensionContext) {
		const at = now();

		state.silentRequests += 1;
		abortRunForLimit(
			state,
			ctx,
			silentRequestMessage(at - state.requestQuietSince, state.silentRequests, factsNow(ctx)),
			at,
		);
	}

	function wakeForJobs(ctx: ExtensionContext, running: BackgroundJob[]) {
		const at = now();
		const facts = factsNow(ctx);

		const jobs = running.map((job) => {
			const known = state.jobs.get(job.id) ?? { count: 0 };
			const silentMs = at - Math.max(job.outputAt ?? 0, known.outputAt ?? 0, job.startedAt);
			const silent = silentMs >= limitMs;
			// WARNING: an agent without exec_command cannot end a job that prints for ever, and the job holds its run (ADR 0012).
			const counts = silent || !facts.execCommand;
			const wakeUp = known.count + (counts ? 1 : 0);

			state.jobs.set(job.id, { ...known, count: wakeUp });
			const stopped = counts && wakeUp >= WAKE_UPS_BEFORE_STOP && job.timeLimitMs === undefined;

			return { job, silentMs, silent, counts, wakeUp, stopped } satisfies QuietJob;
		});

		// WARNING: the wake goes first: the end of the last job ends the held run, which must find the message then.
		deps.wake(jobsMessage(jobs, facts));

		for (const { job, stopped } of jobs) if (stopped) stopJob(job.id, { by: "agent" });
		signOfLife.sign();
	}

	// WARNING: what still counts here can be Pi at work, such as a long compaction, so it gets time before its cancel (ADR 0012).
	function standStill(ctx: ExtensionContext) {
		state.stillLimits += 1;

		const cancelAfter = stillLimitsBeforeCancel(limitMs);

		if (state.stillLimits < cancelAfter) {
			if (!state.signsWithheld) signOfLife.sign();

			return;
		}

		if (ctx.isIdle()) return;

		const message = stillnessMessage(
			{
				compacting: state.phase === "compacting",
				lastedMs: state.stillLimits > cancelAfter ? limitMs : cancelAfter * limitMs,
				cameBack: state.stillLimits > cancelAfter,
			},
			factsNow(ctx),
		);

		if (state.outsideRun === undefined) {
			abortRunForLimit(state, ctx, message, now());

			return;
		}

		if (state.outsideRun === "compaction") state.cancelledCompaction = message;
		ctx.abort();
	}

	function forgetEndedJobs() {
		const running = new Set(listJobs().flatMap((job) => (job.state === "running" ? [job.id] : [])));

		for (const id of state.jobs.keys()) if (!running.has(id)) state.jobs.delete(id);
	}

	return {
		async passed(ctx: ExtensionContext) {
			forgetEndedJobs();
			const standing = standingOf(deps, ctx);

			switch (standing.kind) {
				case "waits":
					state.signsWithheld = false;
					state.stillLimits = 0;
					signOfLife.sign();

					return;
				case "bash":
					await moveCalls(ctx, standing.calls);

					return;
				case "calls":
					stopCalls(ctx, [], []);

					return;
				case "request":
					stopRequest(ctx);

					return;
				case "jobs":
					wakeForJobs(ctx, standing.jobs);

					return;
				case "still":
					standStill(ctx);

					return;
				case "stuck":
			}
		},
	};
}
