import type { ExtensionAPI, ExtensionContext, InputSource } from "@earendil-works/pi-coding-agent";
import { getPublishedRunningSubagentCount } from "../child-run/nested-lifecycle.ts";
import { subscribeRunning } from "../child-run/outstanding-work.ts";
import { runningJobCount, subscribeJobs } from "../jobs/background-jobs.ts";
import { installAnswerHold } from "../messaging/questions/answer-hold.ts";
import type { AnswerWaits } from "../messaging/questions/answer-wait.ts";
import { openQuestion } from "../messaging/questions/open-question.ts";
import type { QuestionOutcome } from "../messaging/questions/question-outcome.ts";
import { resumeInboxDelivery, stopInboxDelivery } from "../messaging/receiver-delivery-state.ts";
import { interruptPending, settledByInterrupt } from "../messaging/run-interrupt.ts";
import { steerStartsTurnSoon } from "../messaging/steer-survives-escape.ts";
import { SUBAGENT_LAUNCH_TOOL_NAMES } from "../tools/tool-names.ts";
import type { ExitSignal } from "./exit-signal.ts";
import { noteOperatorHold, reportPhaseStarted } from "./limits/limits-state.ts";
import type { CompactionAbortTakeover } from "./pi-native-recovery.ts";
import { RECOVERY_NUDGE } from "./provider-error-recovery.ts";
import {
	type AgentLoopMessage,
	findLatestAssistantError,
	lastAssistantMessage,
	type RunErrorRecovery,
} from "./run-error-recovery.ts";

const MAX_CONSECUTIVE_TOOL_BOUNDARY_ENDS = 3;

const AUTO_EXIT_STATUS_KEY = "pi-subagent-auto-exit";

const AUTO_EXIT_DISABLED_MSG = "Auto-exit disabled — close manually or /auto-exit to re-enable";

type InputStreamingBehavior = "steer" | "followUp" | undefined;

function shouldMarkUserTookOver(agentStarted: boolean, streamingBehavior?: InputStreamingBehavior) {
	return agentStarted || streamingBehavior !== undefined;
}

export function isOperatorInput(source: InputSource | undefined) {
	return source !== "extension";
}

export function endedAtToolUseBoundary(messages: readonly AgentLoopMessage[] | undefined) {
	return lastAssistantMessage(messages)?.stopReason === "toolUse";
}

export function shouldAutoExitOnAgentEnd(messages: readonly AgentLoopMessage[] | undefined) {
	return lastAssistantMessage(messages)?.stopReason !== "aborted";
}

function isTerminatingToolResult(result: unknown): result is { terminate: true } {
	return result instanceof Object && "terminate" in result && result.terminate === true;
}

function ownWorkRuns() {
	return getPublishedRunningSubagentCount() > 0 || runningJobCount() > 0;
}

export interface AutoExitDeps {
	exitSignal: ExitSignal;
	recovery: RunErrorRecovery;
	questions: QuestionOutcome;
	waits: AnswerWaits;
	isInteractive: boolean;
	endRun: (ctx: ExtensionContext) => void;
}

export function installAutoExit(pi: ExtensionAPI, deps: AutoExitDeps) {
	const { exitSignal, recovery, questions, waits, isInteractive, endRun } = deps;
	let operatorInputHoldCount = 0;
	let disabledByOperator = false;
	let reArmed = false;
	let agentStarted = false;
	let endAtSettle: { expiredQuestionId: string | undefined } | undefined;
	let consecutiveToolBoundaryEnds = 0;
	let turnTools = { ended: 0, terminating: 0, terminatingLaunches: 0 };
	let sessionCtx: ExtensionContext | undefined;
	let endAfterWork = false;
	let stopWatches: Array<() => void> = [];

	const answerHold = installAnswerHold(pi, {
		waits,
		isInteractive,
		onUnanswered: (ctx, end) => {
			if (end === "escape") {
				stopInboxDelivery();
				disableByOperator(ctx);

				return;
			}

			if (end === "withdrawn" && (ownWorkRuns() || ctx.hasPendingMessages() || !ctx.isIdle())) return;
			endRun(ctx);
		},
	});

	// WARNING: settle an open question at every idle end, also while children run, or the parent's idle clock never sees the wait.
	function settleOpenQuestionAtEnd(ctx: ExtensionContext) {
		const hold = answerHold.holdAtEnd(ctx);

		if (hold === "expired") endAtSettle = { expiredQuestionId: openQuestion()?.id };

		return hold !== "none";
	}

	function disableByOperator(ctx: ExtensionContext) {
		const alreadyDisabled = disabledByOperator;
		disabledByOperator = true;

		if (isInteractive) noteOperatorHold(true);
		questions.suppressForcedExit();
		answerHold.release();

		if (alreadyDisabled || !isInteractive) return;
		ctx.ui.setStatus(AUTO_EXIT_STATUS_KEY, AUTO_EXIT_DISABLED_MSG);
		ctx.ui.notify(AUTO_EXIT_DISABLED_MSG, "warning");
	}

	const takeOverAbortedCompaction: CompactionAbortTakeover = (ctx) => {
		if (isInteractive) disableByOperator(ctx);

		return isInteractive;
	};

	function endAtToolBoundary(ctx: ExtensionContext) {
		recovery.settle(null);
		consecutiveToolBoundaryEnds += 1;

		if (consecutiveToolBoundaryEnds < MAX_CONSECUTIVE_TOOL_BOUNDARY_ENDS) {
			pi.sendUserMessage(RECOVERY_NUDGE, { deliverAs: "steer" });

			return;
		}

		exitSignal.fail(ctx, {
			errorMessage: `Subagent recovery exhausted after ${consecutiveToolBoundaryEnds} consecutive tool-use boundary endings.`,
			stopReason: "toolUse",
		});
	}

	pi.on("agent_start", () => {
		agentStarted = true;
		endAtSettle = undefined;
		endAfterWork = false;
		operatorInputHoldCount = 0;
	});

	pi.on("turn_start", () => {
		if (operatorInputHoldCount > 0) operatorInputHoldCount -= 1;
		turnTools = { ended: 0, terminating: 0, terminatingLaunches: 0 };
	});

	pi.on("tool_execution_end", (event) => {
		turnTools.ended += 1;

		if (!isTerminatingToolResult(event.result)) return;
		turnTools.terminating += 1;

		if (SUBAGENT_LAUNCH_TOOL_NAMES.has(event.toolName)) turnTools.terminatingLaunches += 1;
	});

	pi.on("input", (event, ctx) => {
		// WARNING: recovery nudges arrive as extension input; reading them as an operator takeover resets the failure chain and loops forever.
		if (!isOperatorInput(event.source)) return;

		if (!shouldMarkUserTookOver(agentStarted, event.streamingBehavior)) return;

		if (reArmed) {
			if (event.streamingBehavior === undefined) reArmed = false;
			else operatorInputHoldCount += 1;
		} else if (!disabledByOperator) {
			operatorInputHoldCount += 1;
			disableByOperator(ctx);
		}

		recovery.cancel(true);
	});

	pi.on("agent_end", ({ messages }, ctx) => {
		if (operatorInputHoldCount > 0) operatorInputHoldCount -= 1;
		const finished = shouldAutoExitOnAgentEnd(messages);

		if (!finished || operatorInputHoldCount > 0) {
			if (!finished && isInteractive && !interruptPending()) disableByOperator(ctx);
			recovery.cancel(operatorInputHoldCount > 0);

			return;
		}

		const error = findLatestAssistantError(messages);

		if (disabledByOperator && isInteractive) {
			consecutiveToolBoundaryEnds = 0;
			recovery.settle(error, true);

			return;
		}

		if (endedAtToolUseBoundary(messages)) {
			const stoppedByTools = turnTools.ended > 0 && turnTools.ended === turnTools.terminating;

			if (!stoppedByTools) {
				endAtToolBoundary(ctx);

				return;
			}

			if (turnTools.terminatingLaunches > 0) {
				consecutiveToolBoundaryEnds = 0;
				recovery.settle(null);

				if (!disabledByOperator && !ctx.hasPendingMessages()) settleOpenQuestionAtEnd(ctx);

				return;
			}
		}

		if (error) {
			recovery.recover(error, ctx, takeOverAbortedCompaction);

			return;
		}

		consecutiveToolBoundaryEnds = 0;
		recovery.settle(null, true);

		if (ctx.hasPendingMessages()) return;

		if (disabledByOperator || settleOpenQuestionAtEnd(ctx)) return;

		if (ownWorkRuns()) {
			// WARNING: a pi -p run is held open while its work runs and ends by itself; only a pane stays idle beside it.
			endAfterWork = isInteractive;

			return;
		}

		endAtSettle = { expiredQuestionId: undefined };
	});

	// WARNING: a job that the agent stopped ends after the call, often after the agent's last turn, and wakes nobody: without this look the pane would stay open for ever.
	function lookAfterWorkEnded() {
		const ctx = sessionCtx;

		if (!endAfterWork || !ctx || disabledByOperator || reportPhaseStarted() || ownWorkRuns()) return;

		if (!ctx.isIdle() || ctx.hasPendingMessages() || steerStartsTurnSoon()) return;
		endAfterWork = false;
		endRun(ctx);
	}

	// WARNING: a subagent leaves the running list just before its report starts a turn: look after that.
	function lookSoon() {
		setImmediate(lookAfterWorkEnded);
	}

	pi.on("session_start", (_event, ctx) => {
		sessionCtx = ctx;

		for (const stop of stopWatches.splice(0)) stop();
		stopWatches = [subscribeJobs(lookSoon), subscribeRunning(lookSoon)];
	});

	pi.on("session_shutdown", () => {
		sessionCtx = undefined;

		for (const stop of stopWatches.splice(0)) stop();
	});

	pi.on("agent_settled", (event, ctx) => {
		if (event.aborted) {
			endAtSettle = undefined;
			endAfterWork = false;
			recovery.cancel();

			if (isInteractive && !settledByInterrupt(event)) disableByOperator(ctx);

			return;
		}

		// WARNING: in the report phase the whole-run limit ends the session itself (limits/whole-run-limit.ts), also while jobs and subagents are still stopping; a second end here would record the outcome twice.
		if (reportPhaseStarted()) return;

		if (endAfterWork) lookSoon();

		if (!endAtSettle || disabledByOperator) return;
		const { expiredQuestionId } = endAtSettle;
		const expiredQuestionStillOpen = expiredQuestionId !== undefined && openQuestion()?.id === expiredQuestionId;

		if (!expiredQuestionStillOpen && ownWorkRuns()) return;
		endAtSettle = undefined;
		endRun(ctx);
	});

	pi.registerCommand("auto-exit", {
		description: "Re-enable auto-exit after operator interaction",
		handler: async (_args, ctx) => {
			// WARNING: before the guard: the Escape stop survives a /reload, the closure flag below does not.
			resumeInboxDelivery();
			noteOperatorHold(false);

			if (!disabledByOperator) {
				ctx.ui.notify("Auto-exit is already enabled.", "info");

				return;
			}

			disabledByOperator = false;
			reArmed = true;
			questions.rearmForcedExit();
			ctx.ui.setStatus(AUTO_EXIT_STATUS_KEY, undefined);
			ctx.ui.notify("Auto-exit re-enabled — will close after next response.", "info");
		},
	});

	return { operatorHolds: () => disabledByOperator && isInteractive };
}
