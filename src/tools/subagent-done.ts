import type { ExtensionAPI, Theme } from "@earendil-works/pi-coding-agent";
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
import { installSubagentTimeoutReminders } from "./timeout-reminders.ts";
import { type FinalContextSnapshot, getFinalContextSnapshot } from "./final-context-snapshot.ts";
import {
	isMissingOptionalDependency,
	lazyTypeboxSchemas,
	type ModuleResolutionFailure,
} from "./optional-dependency.ts";
import { ProviderErrorRecoveryController, resolveProviderRecoveryDelaysMs } from "./provider-error-recovery.ts";
import { type CompactionAbortTakeover, installPiNativeRecovery } from "./pi-native-recovery.ts";
import { registerSetTabTitleTool, shouldRegisterSetTabTitleTool } from "./set-tab-title.ts";
import { installQuestionOutcome } from "./question-outcome.ts";
import { SUBAGENT_DONE_TOOL_NAME, SUBAGENT_LAUNCH_TOOL_NAMES, SUBAGENT_TOOL_EXPOSURE } from "./tool-names.ts";
import { installWorktreeChild } from "./worktree-child-hooks.ts";
import { installChildMessaging } from "./child-messaging.ts";
import { installAnswerHold } from "./answer-hold.ts";
import { launchedParentGone } from "../runtime/parent-presence.ts";
import { createAnswerWaitDeclaration } from "./answer-wait-declaration.ts";
import { replyDeadlineMs } from "../runtime/reply-deadline.ts";
import { requestShutdown } from "./child-shutdown.ts";
import { registerHostedTerminalStatus } from "./hosted-terminal-status.ts";

const TOOL_BOUNDARY_RECOVERY_NUDGE = "continue";

const MAX_CONSECUTIVE_TOOL_BOUNDARY_ENDS = 3;

export function isMissingOptionalDependencyForTest(error: ModuleResolutionFailure, id: string): boolean {
	return isMissingOptionalDependency(error, id);
}

// The typebox surface is resolved through the optional loader, never a static
// import: this module is the child extension entrypoint, which must still
// register tools with plain JSON schemas when typebox cannot be resolved.
const doneSchemas = lazyTypeboxSchemas((Type) => ({
	terminatingResult: Type.Object({ terminate: Type.Literal(true) }),
}));

/** True for a tool result that asks Pi to end the turn after the tool batch. */
function isTerminatingToolResult(result: unknown): result is { terminate: true } {
	const typebox = doneSchemas();

	if (typebox) return typebox.Value.Check(typebox.schemas.terminatingResult, result);

	// Plain-JSON fallback for the same shape.
	return result instanceof Object && "terminate" in result && result.terminate === true;
}

/** `subagent_done` takes no parameters; schema via typebox when available, plain JSON otherwise. */
function createDoneToolParams() {
	const typebox = doneSchemas();

	return typebox ? typebox.Type.Object({}) : { type: "object", properties: {}, additionalProperties: false };
}

export default function (pi: ExtensionAPI) {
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
	installWorktreeChild(pi);

	const writeExitSignal = createExitSignalWriter({
		pi,
		getFinalContextUsage: () => finalContextUsage,
		hasDeliveredFinalWarning: () => contextReminders.hasDeliveredFinalWarning(),
	});

	// A question's "needs input" outcome; the takeover machinery below suppresses and re-arms its forced exit.
	const questions = installQuestionOutcome(
		pi,
		{ writeExitSignal, requestShutdown, getOutputTokens: () => outputTokens },
		{ autoExit, isInteractive },
	);

	const deadlineMs = replyDeadlineMs(process.env);
	// A wait for the answer is declared to the parent's idle clock, in the wait tool and in the pane hold below.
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
			// Only interactive panes have a status bar worth updating; background
			// `pi -p` children have no operator watching and no TUI footer.
			showRecoveryCountdown: (ctx, message) => {
				if (isInteractive) ctx.ui.setStatus(recoveryStatusKey, message);
			},
			clearRecoveryCountdown: (ctx) => {
				if (isInteractive) ctx.ui.setStatus(recoveryStatusKey, undefined);
			},
		},
		{ recoveryDelaysMs: resolveProviderRecoveryDelaysMs() },
	);

	// The latest provider error whose recovery window has not yet been superseded
	// by a successful assistant turn. `session_shutdown` uses it to report a clean
	// failure when the process is about to exit before a delayed nudge can fire
	// (notably `pi -p` background children, which exit as soon as Pi's own retries
	// finish).
	let pendingProviderError: {
		errorMessage: string;
		stopReason: "error";
	} | null = null;

	// Context overflow is Pi's to recover; this only bounds how long the child waits for it.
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
		} catch {
			// Tools may not be ready yet, or the extension context may be stale after
			// session shutdown/reload while delayed startup guards are still pending.
		}
	}

	pi.on("session_start", (_event, ctx) => {
		enforceDeniedTools();
		setTimeout(() => enforceDeniedTools(), 0);
		setTimeout(() => enforceDeniedTools(), 250);

		// Register a widget callback so pi can re-render on resize
		ctx.ui.setWidget(
			"subagent-tools",
			(tui: TUI, theme: Theme) => ({
				render: () => {
					const avail = Math.max(1, tui.terminal.columns - 1);

					// Build visible text first, truncate BEFORE ANSI wrapping
					const visibleLabel = subagentAgent ? `${subagentName} (${subagentAgent})` : subagentName;
					const visiblePrefix = "▸ Agent ";

					let displayLabel = visibleLabel;

					if (visiblePrefix.length + visibleLabel.length > avail) {
						const maxLabel = Math.max(0, avail - visiblePrefix.length - 1);
						displayLabel = visibleLabel.slice(0, maxLabel) + "…";
					}

					// Split truncated label into name and suffix for different styling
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

		// A background child has no UI and its `notify` does nothing, so it reports on standard error.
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

	// Every subagent child reports Pi shutdown through the session sidecar. This is
	// the primary lifecycle signal; mux/shell sentinels are only pane-death fallback.
	// If the run ended on an unrecovered provider error, surface that instead of a
	// phony "done" so the parent learns it was a failure, not a clean completion.
	pi.on("session_shutdown", (event) => {
		providerErrorRecovery.cancelPendingRecovery();
		piNativeRecovery.cancel();

		// A /reload replaces this runtime while the session and its run go on: it is no end.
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

		// A shutdown is a lifecycle event, not the child deciding to stop.
		writeExitSignal({ type: "done", outputTokens }, { autonomous: false });
	});

	// `auto-exit: true` closes a settled run. Escape or operator input disables
	// it permanently until /auto-exit re-arms the session.
	const AUTO_EXIT_STATUS_KEY = "pi-subagent-auto-exit";

	if (autoExit) {
		let operatorInputHoldCount = 0;
		let autoExitDisabledByOperator = false;
		let autoExitReArmed = false;
		let agentStarted = false;
		let successPending = false;
		let consecutiveToolBoundaryEnds = 0;
		let toolExecutionsThisTurn = 0;
		let terminatingToolExecutionsThisTurn = 0;
		let terminatingSubagentLaunchesThisTurn = 0;

		const AUTO_EXIT_DISABLED_MSG = "Auto-exit disabled — close manually or /auto-exit to re-enable";

		// A normal end with the open-question check first; the "needs input" it records owns the sidecar against the done.
		const endRun = (ctx: { shutdown: () => void }) => {
			questions.recordOpenQuestionAtEnd();
			writeExitSignal({ type: "done", outputTokens }, { supersede: true });
			requestShutdown(ctx);
		};

		// An interactive child stays open while its question is open (ticket 14); Escape during the hold is a takeover.
		const answerHold = installAnswerHold(pi, {
			deadlineMs,
			isInteractive,
			parentGone: launchedParentGone(process.env),
			declaration: answerWait,
			onEscape: (ctx) => disableAutoExitByOperator(ctx),
			endRun,
		});

		// Single owner of the disabled latch and the operator-facing status/toast.
		// Called from the `input` handler (every qualifying operator input except the
		// one-shot /auto-exit re-arm) and the aborted `agent_end` branch (Escape fires
		// no input event). Notifying at the disable moment — not from an agent_end
		// branch gated on operatorInputQueuedThisRun, which a follow-up/idle prompt's
		// new agent_start clears — keeps follow-ups and idle prompts from going silent.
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

		// Escape during Pi's overflow compaction aborts only that compaction (ticket 23). In a pane it is the
		// operator's takeover like any other Escape; a background child has no operator, so the abort fails it.
		const takeOverAbortedCompaction: CompactionAbortTakeover = (ctx) => {
			if (!isInteractive) return false;
			providerErrorRecovery.cancelPendingRecovery();
			disableAutoExitByOperator(ctx);

			return true;
		};

		pi.on("agent_start", () => {
			agentStarted = true;
			successPending = false;
			operatorInputHoldCount = 0;
		});

		pi.on("turn_start", () => {
			// Each queued input holds auto-exit once. Release one at the first
			// turn_start that sees it; a queued steer lands after agent_start.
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
			// The recovery controller sends `source: "extension"` nudges. Those
			// must never read as operator takeover — treating them as manual input
			// would reset the consecutive-failure chain and loop forever.
			if (!isOperatorInput(event.source)) return;

			// Ignore the initial task message that starts an autonomous subagent.
			// Inputs while streaming, queued follow-ups, or later manual prompts mean
			// the operator is steering and the child should stay open for that turn.
			if (!shouldMarkUserTookOver(agentStarted, event.streamingBehavior)) return;

			if (autoExitReArmed) {
				if (event.streamingBehavior === "steer" || event.streamingBehavior === "followUp") {
					// A queued steer/follow-up sent before the re-arm drains into this
					// run: hold auto-exit once so the child stays open to answer it.
					// The re-arm survives until a fresh interactive prompt arrives.
					operatorInputHoldCount += 1;
				} else {
					// A fresh interactive prompt consumes the re-arm.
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
			// A turn with no tool calls fires no turn_start. Release one hold at
			// agent_end only when no turn started since the last input.
			if (operatorInputHoldCount > 0) operatorInputHoldCount -= 1;
			const messages = event.messages;
			const shouldExit = shouldAutoExitOnAgentEnd(messages);

			if (!shouldExit || operatorInputHoldCount > 0) {
				// Agent turn was aborted (Escape), or the operator sent a queued
				// steering message. Leave the session open and cancel any pending
				// autonomous recovery action. Escape fires no `input` event, so this
				// aborted branch is the only place it can disable + notify; operator
				// steers/follow-ups already notified from the `input` handler.
				if (!shouldExit && isInteractive) {
					disableAutoExitByOperator(ctx);
				}

				providerErrorRecovery.cancelPendingRecovery(operatorInputHoldCount > 0);
				piNativeRecovery.cancel();

				return;
			}

			// After a takeover the operator owns every later run until /auto-exit (ticket 24): none of the child's own
			// recovery starts (nudge, forced close, deadline on Pi's overflow recovery). Pi's retry and compaction go on.
			// The run's error is kept for a quit and a successful run clears it. A background child has no operator,
			// so its recovery stays on.
			if (autoExitDisabledByOperator && isInteractive) {
				pendingProviderError = findLatestAssistantError(messages);
				consecutiveToolBoundaryEnds = 0;
				providerErrorRecovery.cancelPendingRecovery(true);
				piNativeRecovery.cancel();

				return;
			}

			// An agent loop cannot be complete when its last assistant message still
			// requests tool execution. Some providers occasionally stop Pi at this
			// boundary instead of continuing after the tool result. Nudge immediately
			// so background children do not exit before a delayed retry can fire, but
			// bound the retries so a persistently broken provider cannot loop forever.
			const intentionallyTerminatedToolBatch =
				toolExecutionsThisTurn > 0 && toolExecutionsThisTurn === terminatingToolExecutionsThisTurn;

			const coordinatorOnlyTurnStop = intentionallyTerminatedToolBatch && terminatingSubagentLaunchesThisTurn > 0;

			if (endedAtToolUseBoundary(messages) && coordinatorOnlyTurnStop) {
				pendingProviderError = null;
				providerErrorRecovery.cancelPendingRecovery();
				piNativeRecovery.cancel();
				consecutiveToolBoundaryEnds = 0;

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

			// Provider errors can arrive before Pi's own retry machinery is truly done:
			// a retryable error fires an agent_end, then Pi retries and may fire a
			// second agent_end that succeeds. Arm a recovery window instead of killing
			// immediately; any later successful assistant turn cancels it. The parent
			// only receives a failure once the window actually fires (interactive panes)
			// or the process exits still unrecovered (background `pi -p` children).
			const errorInfo = findLatestAssistantError(messages);

			if (errorInfo) {
				pendingProviderError = errorInfo;

				if (errorInfo.recoveryKind === "pi") {
					// Context overflow is recoverable by Pi's native compaction path,
					// which runs after extension agent_end handlers. Do not enqueue a
					// generic "continue" nudge here: ctx.isIdle() can become true while
					// compaction is still in flight, racing the native compact-and-retry.
					// If Pi does not start or finish that native path, fail explicitly so
					// interactive auto-exit children do not stay open forever.
					providerErrorRecovery.cancelPendingRecovery();
					piNativeRecovery.defer(errorInfo, ctx, takeOverAbortedCompaction);

					return;
				}

				if (errorInfo.recoveryKind === "none") {
					providerErrorRecovery.cancelPendingRecovery();
					piNativeRecovery.cancel();
					// Defer stamping the failure while Pi's in-flight retry may still
					// recover. If the child really dies, session_shutdown reports it
					// from pendingProviderError.
					requestShutdown(ctx);

					return;
				}

				piNativeRecovery.cancel();
				providerErrorRecovery.handleProviderError(errorInfo, ctx);

				return;
			}

			// A successful assistant turn supersedes earlier errors and their recovery, whether or not the run can close yet.
			pendingProviderError = null;
			consecutiveToolBoundaryEnds = 0;
			providerErrorRecovery.cancelPendingRecovery(true);
			piNativeRecovery.cancel();

			if (ctx.hasPendingMessages?.()) return;

			// Keep the coordinator alive until every live child and background job (ADR 0007) has reported back.
			if (getPublishedRunningSubagentCount() > 0 || runningJobCount() > 0) return;

			if (autoExitDisabledByOperator || answerHold.holdsAtEnd(ctx)) return;
			successPending = true;
		});

		pi.on("agent_settled", (event, ctx) => {
			// agent_end precedes queued work and before-settle continuations.
			if (event.aborted) {
				// An abort with no later agent_end (Escape during before-settle) belongs to the operator or the caller:
				// recovery armed at the earlier agent_end must not nudge, fail or close the run.
				successPending = false;
				providerErrorRecovery.cancelPendingRecovery();
				piNativeRecovery.cancel();

				if (isInteractive) disableAutoExitByOperator(ctx);

				return;
			}

			if (!successPending || autoExitDisabledByOperator) return;

			if (getPublishedRunningSubagentCount() > 0 || runningJobCount() > 0) return;
			successPending = false;
			endRun(ctx);
		});

		// /auto-exit re-enables auto-exit after operator interaction disabled it.
		pi.registerCommand?.("auto-exit", {
			description: "Re-enable auto-exit after operator interaction",
			handler: async (_args, ctx) => {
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

	// set_tab_title is a child-side protocol tool.
	// The mandatory child extension registers it under the same opt-in as the
	// parent so the declared contract holds even when `extensions: none` strips
	// the main pi-subagents extension from the child.
	if (shouldRegisterSetTabTitleTool(new Set(denied))) {
		registerSetTabTitleTool(pi);
	}
}
