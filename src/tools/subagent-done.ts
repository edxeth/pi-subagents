import { agentTag } from "../agents/agent-tag.ts";
import type { ExtensionAPI, ExtensionContext, Theme } from "@earendil-works/pi-coding-agent";
import type { TUI } from "@earendil-works/pi-tui";
import {
	endedAtToolUseBoundary,
	findLatestAssistantError,
	isOperatorInput,
	shouldAutoExitOnAgentEnd,
	shouldMarkUserTookOver,
} from "../auto-exit.ts";
import { applyChildSystemPromptOverrides } from "./child-system-prompt.ts";
import { getPublishedRunningSubagentCount } from "../runtime/nested-lifecycle.ts";
import { runningJobCount } from "../runtime/background-jobs.ts";
import { filterToolNames, getDeniedToolNames, shouldRegisterSubagentDone } from "./denied-tools.ts";
import { installSubagentContextReminders } from "./context-reminders.ts";
import { createExitSignalWriter } from "./exit-signal.ts";
import { installChildProgressStamp } from "./child-progress-stamp.ts";
import { installChildStateRecorder } from "../session/child-state-recorder.ts";
import { installRunOpenMarker } from "../session/run-open-marker.ts";
import { installEphemeralSessionExit } from "../session/ephemeral-session.ts";
import { installRunUsageReport } from "../session/run-usage-report.ts";
import { interruptPending, settledByInterrupt } from "../runtime/run-interrupt.ts";
import { installSubagentTimeoutReminders } from "./timeout-reminders.ts";
import { type FinalContextSnapshot, getFinalContextSnapshot } from "./final-context-snapshot.ts";
import { lazyTypeboxSchemas } from "./optional-dependency.ts";
import { ProviderErrorRecoveryController, resolveProviderRecoveryDelaysMs } from "./provider-error-recovery.ts";
import { type CompactionAbortTakeover, installPiNativeRecovery } from "./pi-native-recovery.ts";
import { installQuestionOutcome } from "./question-outcome.ts";
import { endAnswerWait, openQuestion } from "../runtime/open-question.ts";
import { resumeInboxDelivery, stopInboxDelivery } from "../runtime/receiver-delivery-state.ts";
import { SUBAGENT_DONE_TOOL_NAME, SUBAGENT_LAUNCH_TOOL_NAMES, SUBAGENT_TOOL_EXPOSURE } from "./tool-names.ts";
import { installWorktreeChild } from "./worktree-child-hooks.ts";
import { installChildMessaging } from "./child-messaging.ts";
import { installAnswerHold } from "./answer-hold.ts";
import { launchedParentGone } from "../runtime/parent-presence.ts";
import { type AnswerWaitDeclaration, createAnswerWaitDeclaration } from "./answer-wait-declaration.ts";
import { replyDeadlineMs } from "../runtime/reply-deadline.ts";
import { requestShutdown } from "./child-shutdown.ts";
import { registerHostedTerminalStatus } from "./hosted-terminal-status.ts";
import { childHelperOwnsSessionBash, childHelperRegistersExecCommand } from "./child-exec-command-owner.ts";
import { installChildJobLifecycle } from "./child-job-lifecycle.ts";

type ChildExecCommandModule = Pick<typeof import("./child-exec-command.ts"), "default">;

type ChildExecCommandLoader = () => Promise<ChildExecCommandModule>;

const loadChildExecCommand: ChildExecCommandLoader = () => import("./child-exec-command.ts");

const TOOL_BOUNDARY_RECOVERY_NUDGE = "continue";

const MAX_CONSECUTIVE_TOOL_BOUNDARY_ENDS = 3;

const doneSchemas = lazyTypeboxSchemas((Type) => ({
	terminatingResult: Type.Object({ terminate: Type.Literal(true) }),
}));

function ownWorkRuns() {
	return getPublishedRunningSubagentCount() > 0 || runningJobCount() > 0;
}

function isTerminatingToolResult(result: unknown): result is { terminate: true } {
	const typebox = doneSchemas();

	if (typebox) return typebox.Value.Check(typebox.schemas.terminatingResult, result);

	return result instanceof Object && "terminate" in result && result.terminate === true;
}

function createDoneToolParams() {
	const typebox = doneSchemas();

	return typebox ? typebox.Type.Object({}) : { type: "object", properties: {}, additionalProperties: false };
}

export interface SubagentDoneRuntime {
	exit?: (code: number) => void;
}

export function installSubagentDone(pi: ExtensionAPI, runtime: SubagentDoneRuntime = {}) {
	const doneParams = createDoneToolParams();

	const autoExit = process.env.PI_SUBAGENT_AUTO_EXIT === "1";
	const isInteractive = !!process.env.PI_SUBAGENT_SURFACE;
	const denied: string[] = getDeniedToolNames(autoExit);
	let outputTokens = 0;
	let finalContextUsage: FinalContextSnapshot | undefined;
	const contextReminders = installSubagentContextReminders(pi);
	installSubagentTimeoutReminders(pi);
	registerHostedTerminalStatus(pi);
	installChildProgressStamp(pi);
	installChildStateRecorder(pi);
	installRunOpenMarker(pi);
	installEphemeralSessionExit();
	const runUsage = installRunUsageReport(pi);
	installWorktreeChild(pi);

	const writeExitSignal = createExitSignalWriter({
		pi,
		getFinalContextUsage: () => finalContextUsage,
		hasDeliveredFinalWarning: () => contextReminders.hasDeliveredFinalWarning(),
		flushRunUsage: () => runUsage.flush(),
	});

	const questions = installQuestionOutcome(
		pi,
		{ writeExitSignal, requestShutdown, getOutputTokens: () => outputTokens, exit: runtime.exit },
		{ autoExit, isInteractive },
	);

	const deadlineMs = replyDeadlineMs(process.env);
	const answerWait = createAnswerWaitDeclaration(process.env);
	installChildMessaging(pi, process.env, denied, questions, deadlineMs, answerWait);

	const subagentName = process.env.PI_SUBAGENT_NAME ?? "";
	const subagentAgent = process.env.PI_SUBAGENT_AGENT ?? "";
	const recoveryStatusKey = "pi-subagent-recovery";

	const providerErrorRecovery = new ProviderErrorRecoveryController(
		{
			sendUserMessage: (message) => pi.sendUserMessage(message),
			requestShutdown,
			writeExitSignal,
			getOutputTokens: () => outputTokens,
			showRecoveryCountdown: (ctx, message) => {
				if (isInteractive) ctx.ui.setStatus(recoveryStatusKey, message);
			},
			clearRecoveryCountdown: (ctx) => {
				if (isInteractive) ctx.ui.setStatus(recoveryStatusKey, undefined);
			},
		},
		{ recoveryDelaysMs: resolveProviderRecoveryDelaysMs() },
	);

	let pendingProviderError: {
		errorMessage: string;
		stopReason: "error";
	} | null = null;

	const piNativeRecovery = installPiNativeRecovery(pi, {
		writeExitSignal,
		requestShutdown,
		getOutputTokens: () => outputTokens,
	});

	function enforceDeniedTools() {
		try {
			const deniedNames = getDeniedToolNames(autoExit);
			const allowedTools = filterToolNames(pi.getActiveTools(), deniedNames);
			pi.setActiveTools(allowedTools);
		} catch {}
	}

	pi.on("session_start", (_event, ctx) => {
		enforceDeniedTools();
		setTimeout(() => enforceDeniedTools(), 0);
		setTimeout(() => enforceDeniedTools(), 250);

		ctx.ui.setWidget(
			"subagent-tools",
			(tui: TUI, theme: Theme) => ({
				render: () => {
					const avail = Math.max(1, tui.terminal.columns - 1);

					const visibleLabel = subagentAgent ? `${subagentName} ${agentTag(subagentAgent)}` : subagentName;
					const visiblePrefix = "▸ Agent ";

					let displayLabel = visibleLabel;

					if (visiblePrefix.length + visibleLabel.length > avail) {
						const maxLabel = Math.max(0, avail - visiblePrefix.length - 1);
						displayLabel = visibleLabel.slice(0, maxLabel) + "…";
					}

					const nameLen = Math.min(subagentName.length, displayLabel.length);
					const styledName = theme.bold(displayLabel.slice(0, nameLen));
					const styledSuffix = nameLen < displayLabel.length ? theme.fg("muted", displayLabel.slice(nameLen)) : "";

					const line = `${theme.fg("accent", "▸")} ${theme.fg("accent", "Agent")} ${styledName}${styledSuffix}`;

					return [line];
				},
				invalidate: () => {},
			}),
			{ placement: "aboveEditor" },
		);
	});

	pi.on("before_agent_start", (event, ctx) => {
		enforceDeniedTools();

		return applyChildSystemPromptOverrides(event, (message) => {
			if (ctx.hasUI) ctx.ui.notify(message, "warning");
			else console.error(`[pi-subagents] ${message}`);
		});
	});

	pi.on("message_end", (event, ctx) => {
		const message = event.message;

		if (message.role !== "assistant") return;

		if (!message.usage) return;
		outputTokens += message.usage.output;
		finalContextUsage = getFinalContextSnapshot(ctx) ?? finalContextUsage;
	});

	pi.on("session_shutdown", (event) => {
		providerErrorRecovery.cancelPendingRecovery();
		piNativeRecovery.cancel();

		if (event.reason === "reload") return;

		if (pendingProviderError) {
			writeExitSignal({
				type: "error",
				errorMessage: pendingProviderError.errorMessage,
				stopReason: pendingProviderError.stopReason,
				outputTokens,
			});

			return;
		}

		writeExitSignal({ type: "done", outputTokens }, { autonomous: false });
	});

	const AUTO_EXIT_STATUS_KEY = "pi-subagent-auto-exit";

	if (!autoExit && isInteractive) installAttendedAnswerHold(pi, deadlineMs, answerWait);

	if (autoExit) {
		let operatorInputHoldCount = 0;
		let autoExitDisabledByOperator = false;
		let autoExitReArmed = false;
		let agentStarted = false;
		let successPending = false;
		let expiredQuestionId: string | undefined;
		let consecutiveToolBoundaryEnds = 0;
		let toolExecutionsThisTurn = 0;
		let terminatingToolExecutionsThisTurn = 0;
		let terminatingSubagentLaunchesThisTurn = 0;

		const AUTO_EXIT_DISABLED_MSG = "Auto-exit disabled — close manually or /auto-exit to re-enable";

		const endRun = (ctx: { shutdown: () => void }) => {
			questions.recordOpenQuestionAtEnd();
			writeExitSignal({ type: "done", outputTokens }, { supersede: true });
			requestShutdown(ctx);
		};

		const answerHold = installAnswerHold(pi, {
			deadlineMs,
			isInteractive,
			parentGone: launchedParentGone(process.env),
			declaration: answerWait,
			onEscape: (ctx) => {
				stopInboxDelivery();
				disableAutoExitByOperator(ctx);
			},
			endRun,
			endAtNormalEnd: (ctx) => {
				if (ownWorkRuns() || ctx.hasPendingMessages?.() || !ctx.isIdle()) return;
				endRun(ctx);
			},
		});

		// WARNING: settle an open question at every idle end, also while children run, or the parent's idle clock never sees the wait.
		const settleOpenQuestionAtEnd = (ctx: ExtensionContext) => {
			const hold = answerHold.holdAtEnd(ctx);

			if (hold === "expired") {
				successPending = true;
				expiredQuestionId = openQuestion()?.id;
			}

			return hold !== "none";
		};

		const disableAutoExitByOperator = (ctx: {
			ui: { setStatus(key: string, message?: string): void; notify(message: string, tone?: string): void };
		}) => {
			const alreadyDisabled = autoExitDisabledByOperator;
			autoExitDisabledByOperator = true;
			questions.suppressForcedExit();
			answerHold.release();

			if (alreadyDisabled) return;

			if (!isInteractive) return;
			ctx.ui.setStatus(AUTO_EXIT_STATUS_KEY, AUTO_EXIT_DISABLED_MSG);
			ctx.ui.notify(AUTO_EXIT_DISABLED_MSG, "warning");
		};

		const takeOverAbortedCompaction: CompactionAbortTakeover = (ctx) => {
			if (!isInteractive) return false;
			providerErrorRecovery.cancelPendingRecovery();
			disableAutoExitByOperator(ctx);

			return true;
		};

		pi.on("agent_start", () => {
			agentStarted = true;
			successPending = false;
			expiredQuestionId = undefined;
			operatorInputHoldCount = 0;
		});

		pi.on("turn_start", () => {
			if (operatorInputHoldCount > 0) operatorInputHoldCount -= 1;
			toolExecutionsThisTurn = 0;
			terminatingToolExecutionsThisTurn = 0;
			terminatingSubagentLaunchesThisTurn = 0;
		});

		pi.on("tool_execution_end", (event) => {
			toolExecutionsThisTurn += 1;

			if (!isTerminatingToolResult(event.result)) return;
			terminatingToolExecutionsThisTurn += 1;

			if (SUBAGENT_LAUNCH_TOOL_NAMES.has(event.toolName)) terminatingSubagentLaunchesThisTurn += 1;
		});

		pi.on("input", (event, ctx) => {
			// WARNING: recovery nudges arrive as extension input; reading them as an operator takeover resets the failure chain and loops forever.
			if (!isOperatorInput(event.source)) return;

			if (!shouldMarkUserTookOver(agentStarted, event.streamingBehavior)) return;

			if (autoExitReArmed) {
				if (event.streamingBehavior === "steer" || event.streamingBehavior === "followUp") {
					operatorInputHoldCount += 1;
				} else {
					autoExitReArmed = false;
				}
			} else if (!autoExitDisabledByOperator) {
				operatorInputHoldCount += 1;
				disableAutoExitByOperator(ctx);
			}

			providerErrorRecovery.cancelPendingRecovery(true);
			piNativeRecovery.cancel();
		});

		pi.on("agent_end", (event, ctx) => {
			if (operatorInputHoldCount > 0) operatorInputHoldCount -= 1;
			const messages = event.messages;
			const shouldExit = shouldAutoExitOnAgentEnd(messages);

			if (!shouldExit || operatorInputHoldCount > 0) {
				if (!shouldExit && isInteractive && !interruptPending()) {
					disableAutoExitByOperator(ctx);
				}

				providerErrorRecovery.cancelPendingRecovery(operatorInputHoldCount > 0);
				piNativeRecovery.cancel();

				return;
			}

			if (autoExitDisabledByOperator && isInteractive) {
				pendingProviderError = findLatestAssistantError(messages);
				consecutiveToolBoundaryEnds = 0;
				providerErrorRecovery.cancelPendingRecovery(true);
				piNativeRecovery.cancel();

				return;
			}

			const intentionallyTerminatedToolBatch =
				toolExecutionsThisTurn > 0 && toolExecutionsThisTurn === terminatingToolExecutionsThisTurn;

			const coordinatorOnlyTurnStop = intentionallyTerminatedToolBatch && terminatingSubagentLaunchesThisTurn > 0;

			if (endedAtToolUseBoundary(messages) && coordinatorOnlyTurnStop) {
				pendingProviderError = null;
				providerErrorRecovery.cancelPendingRecovery();
				piNativeRecovery.cancel();
				consecutiveToolBoundaryEnds = 0;

				if (!autoExitDisabledByOperator && !ctx.hasPendingMessages?.()) settleOpenQuestionAtEnd(ctx);

				return;
			}

			if (endedAtToolUseBoundary(messages) && !intentionallyTerminatedToolBatch) {
				pendingProviderError = null;
				providerErrorRecovery.cancelPendingRecovery();
				piNativeRecovery.cancel();
				consecutiveToolBoundaryEnds += 1;

				if (consecutiveToolBoundaryEnds < MAX_CONSECUTIVE_TOOL_BOUNDARY_ENDS) {
					pi.sendUserMessage(TOOL_BOUNDARY_RECOVERY_NUDGE, {
						deliverAs: "steer",
					});

					return;
				}

				writeExitSignal({
					type: "error",
					errorMessage:
						`Subagent recovery exhausted after ${consecutiveToolBoundaryEnds} consecutive ` +
						"tool-use boundary endings.",
					stopReason: "toolUse",
					outputTokens,
				});
				requestShutdown(ctx);

				return;
			}

			const errorInfo = findLatestAssistantError(messages);

			if (errorInfo) {
				pendingProviderError = errorInfo;

				if (errorInfo.recoveryKind === "pi") {
					// WARNING: no "continue" nudge on an overflow: ctx.isIdle() turns true during Pi's compaction and the nudge races its compact-and-retry.
					providerErrorRecovery.cancelPendingRecovery();
					piNativeRecovery.defer(errorInfo, ctx, takeOverAbortedCompaction);

					return;
				}

				if (errorInfo.recoveryKind === "none") {
					providerErrorRecovery.cancelPendingRecovery();
					piNativeRecovery.cancel();
					requestShutdown(ctx);

					return;
				}

				piNativeRecovery.cancel();
				providerErrorRecovery.handleProviderError(errorInfo, ctx);

				return;
			}

			pendingProviderError = null;
			consecutiveToolBoundaryEnds = 0;
			providerErrorRecovery.cancelPendingRecovery(true);
			piNativeRecovery.cancel();

			if (ctx.hasPendingMessages?.()) return;

			if (autoExitDisabledByOperator || settleOpenQuestionAtEnd(ctx) || ownWorkRuns()) return;
			successPending = true;
		});

		pi.on("agent_settled", (event, ctx) => {
			if (event.aborted) {
				successPending = false;
				expiredQuestionId = undefined;
				providerErrorRecovery.cancelPendingRecovery();
				piNativeRecovery.cancel();

				if (isInteractive && !settledByInterrupt(event)) disableAutoExitByOperator(ctx);

				return;
			}

			if (!successPending || autoExitDisabledByOperator) return;

			const expiredQuestionStillOpen = expiredQuestionId !== undefined && openQuestion()?.id === expiredQuestionId;

			if (!expiredQuestionStillOpen && ownWorkRuns()) return;
			successPending = false;
			expiredQuestionId = undefined;
			endRun(ctx);
		});

		pi.registerCommand?.("auto-exit", {
			description: "Re-enable auto-exit after operator interaction",
			handler: async (_args, ctx) => {
				// WARNING: before the guard: the Escape stop survives a /reload, the closure flag below does not.
				resumeInboxDelivery();

				if (!autoExitDisabledByOperator) {
					ctx.ui.notify("Auto-exit is already enabled.", "info");

					return;
				}

				autoExitDisabledByOperator = false;
				autoExitReArmed = true;
				questions.rearmForcedExit();
				ctx.ui.setStatus(AUTO_EXIT_STATUS_KEY, undefined);
				ctx.ui.notify("Auto-exit re-enabled — will close after next response.", "info");
			},
		});
	}

	if (shouldRegisterSubagentDone(autoExit, denied, isInteractive)) {
		pi.registerTool({
			name: SUBAGENT_DONE_TOOL_NAME,
			label: "Subagent Done",
			exposure: SUBAGENT_TOOL_EXPOSURE,
			description:
				"Call this tool when you have completed your task. " +
				"It will close this session and return your results to the main session. " +
				"Your LAST assistant message before calling this becomes the summary returned to the caller.",
			parameters: doneParams,
			async execute(_toolCallId, _params, _signal, _onUpdate, ctx) {
				const needsInput = questions.recordOpenQuestionAtEnd();
				writeExitSignal({ type: "done", outputTokens }, { supersede: true });
				requestShutdown(ctx);

				const ending = needsInput
					? 'Your question to your parent is still open, so this run ends as "needs input". '
					: "";

				return {
					content: [{ type: "text", text: `${ending}Shutting down subagent session.` }],
					details: {},
				};
			},
		});
	}
}

const ANSWER_WAIT_ENDED_TYPE = "pi-subagent-answer-wait-ended";

// WARNING: an interactive child without auto-exit waits for the answer like an auto-exit one (footer, declared wait, parent presence), but its pane stays open: at the deadline or when the parent is gone only the wait ends, and no outcome is written, because the parent's watcher closes the pane on any exit record. The question stays open; it is the outcome when the session ends (question-outcome.ts).
function installAttendedAnswerHold(pi: ExtensionAPI, deadlineMs: number, declaration: AnswerWaitDeclaration) {
	const answerHold = installAnswerHold(pi, {
		deadlineMs,
		isInteractive: true,
		parentGone: launchedParentGone(process.env),
		declaration,
		onEscape: () => {
			const open = openQuestion();

			if (open) endAnswerWait(open.id, "escape");
			stopInboxDelivery();
		},
		endRun: () => {
			const open = openQuestion();

			if (!open) return;
			const atDeadline = Date.now() >= open.askedAt + deadlineMs;
			endAnswerWait(open.id, atDeadline ? "deadline" : "parent-gone");

			const cause = atDeadline
				? "No answer to your question came by the reply deadline."
				: "Your parent has no running process, so no answer can come now.";

			pi.sendMessage(
				{
					customType: ANSWER_WAIT_ENDED_TYPE,
					content: `${cause} Your question ${open.id} stays open: an answer that still arrives starts your next turn. This session stays open; when it ends with the question open, the question is its outcome, "needs input", unless a time limit ends it.`,
					display: true,
				},
				{ triggerTurn: false },
			);
		},
		endAtNormalEnd: () => {},
	});

	pi.on("agent_settled", (event, ctx) => {
		const open = openQuestion();

		if (event.aborted || !open || open.waitEnded !== undefined || ctx.hasPendingMessages?.()) return;
		answerHold.holdAtEnd(ctx);
	});
}

// WARNING: the opt-in's module loads only on the opt-in, so the default child graph stays free of typebox and pi-tui; Pi awaits the load before the session starts.
export default function (pi: ExtensionAPI, runtime: SubagentDoneRuntime = {}) {
	installSubagentDone(pi, runtime);

	if (!childHelperOwnsSessionBash()) return undefined;
	const registersTool = childHelperRegistersExecCommand(getDeniedToolNames(process.env.PI_SUBAGENT_AUTO_EXIT === "1"));
	const sessionBash = installChildJobLifecycle(pi, { exitRendererOnMove: !registersTool });

	if (!registersTool) return undefined;

	return loadChildExecCommand().then((module) => module.default(pi, sessionBash));
}
