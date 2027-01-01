import {
	childAgent,
	childAutoExits,
	childLaunchName,
	isInteractiveChild,
	launchedDeniedTools,
} from "../launch-contract/child-launch-env.ts";
import type { ExtensionAPI, Theme } from "@earendil-works/pi-coding-agent";
import type { TUI } from "@earendil-works/pi-tui";
import { installAttendedAnswerHold } from "../messaging/questions/attended-answer-hold.ts";
import { installAutoExit } from "./auto-exit.ts";
import { applyChildSystemPromptOverrides } from "./child-system-prompt.ts";
import { filterToolNames, getDeniedToolNames, shouldRegisterSubagentDone } from "./denied-tools.ts";
import { installSubagentContextReminders } from "./context-reminders.ts";
import { registerDoneTool } from "./done-tool.ts";
import { installExitSignal, requestShutdown, type ShutdownContext } from "./exit-signal.ts";
import { installChildLimits } from "./limits/child-limits.ts";
import { operatorHoldsPane } from "./limits/limits-state.ts";
import type { LimitClock } from "./limits/limit-clock.ts";
import { installChildStateRecorder } from "../child-state/child-state-recorder.ts";
import { installRunOpenMarker } from "../child-run/run-open-marker.ts";
import { installEphemeralSessionExit } from "../child-run/ephemeral-session.ts";
import { installRunUsageReport } from "../session/run-usage-report.ts";
import { installSubagentTimeoutReminders } from "./timeout-reminders.ts";
import { installRunErrorRecovery } from "./run-error-recovery.ts";
import { installOpenJobsReminder } from "./open-jobs-reminder.ts";
import { installQuestionOutcome } from "../messaging/questions/question-outcome.ts";
import { installWorktreeChild } from "../worktree/lifecycle/worktree-child-hooks.ts";
import { installChildMessaging } from "../messaging/tool/child-messaging.ts";
import { createAnswerWaits } from "../messaging/questions/answer-wait.ts";
import { registerHostedTerminalStatus } from "./hosted-terminal-status.ts";
import {
	childHelperOwnsSessionBash,
	childHelperRegistersExecCommand,
} from "../jobs/command/child-exec-command-owner.ts";
import { SESSION_JOBS } from "../jobs/background-jobs-session-end.ts";
import { RECORDED_SESSION_WORK } from "../jobs/recorded-session-work.ts";
import { installChildJobLifecycle } from "./child-job-lifecycle.ts";
import { paneIdentityLine } from "./pane-identity.ts";

export interface SubagentDoneRuntime {
	exit?: (code: number) => void;
	limitClock?: LimitClock;
}

export function installSubagentDone(pi: ExtensionAPI, runtime: SubagentDoneRuntime = {}) {
	const autoExit = childAutoExits();
	const isInteractive = isInteractiveChild();
	const denied = getDeniedToolNames(autoExit);
	const name = childLaunchName() ?? "";
	const agent = childAgent() ?? "";
	const contextReminders = installSubagentContextReminders(pi);
	installSubagentTimeoutReminders(pi);
	registerHostedTerminalStatus(pi);
	installChildStateRecorder(pi, RECORDED_SESSION_WORK);
	installRunOpenMarker(pi);
	installEphemeralSessionExit();
	const runUsage = installRunUsageReport(pi);
	installWorktreeChild(pi);

	const exitSignal = installExitSignal(pi, {
		hasDeliveredFinalWarning: contextReminders.hasDeliveredFinalWarning,
		flushRunUsage: () => runUsage.flush(),
	});

	const questions = installQuestionOutcome(
		pi,
		{
			writeExitSignal: exitSignal.write,
			requestShutdown,
			jobs: SESSION_JOBS,
			exit: runtime.exit,
		},
		{ autoExit, isInteractive },
	);

	const waits = createAnswerWaits(process.env);
	const { reachesParent } = installChildMessaging(pi, process.env, denied, questions, waits);
	const recovery = installRunErrorRecovery(pi, exitSignal, isInteractive);

	const enforceDeniedTools = () => pi.setActiveTools(filterToolNames(pi.getActiveTools(), denied));

	pi.on("session_start", (_event, ctx) => {
		enforceDeniedTools();
		ctx.ui.setWidget(
			"subagent-tools",
			(tui: TUI, theme: Theme) => ({
				render: (width: number) => [paneIdentityLine(theme, name, agent, Math.min(width, tui.terminal.columns))],
				invalidate: () => {},
			}),
			{ placement: "aboveEditor" },
		);
	});

	pi.on("before_agent_start", (event, ctx) => {
		enforceDeniedTools();

		return applyChildSystemPromptOverrides(
			event,
			{ interactive: isInteractive, autoExit, reachesParent },
			(message) => {
				if (ctx.hasUI) ctx.ui.notify(message, "warning");
				else console.error(`[pi-subagents] ${message}`);
			},
		);
	});

	// WARNING: after installQuestionOutcome, whose session_shutdown handler records an open question first; this plain outcome then finds that record and leaves it.
	pi.on("session_shutdown", (event) => {
		recovery.cancel();

		if (event.reason !== "reload") exitSignal.recordShutdown(recovery.unresolvedError());
	});

	const endRun = (ctx: ShutdownContext) => {
		const needsInput = questions.recordOpenQuestionAtEnd();
		exitSignal.finish(ctx);

		return { needsInput };
	};

	const autoExiting = autoExit
		? installAutoExit(pi, { exitSignal, recovery, questions, waits, isInteractive, endRun })
		: undefined;

	if (!autoExiting && isInteractive) installAttendedAnswerHold(pi, waits);

	if (autoExiting) {
		installOpenJobsReminder(pi, { closesWhenDone: () => !autoExiting.operatorHolds() && !operatorHoldsPane() });
	}

	installChildLimits(pi, {
		exitSignal,
		waits,
		closesWhenDone: () => autoExiting !== undefined && !operatorHoldsPane(),
		// WARNING: auto-exit itself, which recovers a failed request, forgets the operator's hold at a /reload; the limits do not.
		recoversErrors: () => autoExiting !== undefined && !autoExiting.operatorHolds(),
		clock: runtime.limitClock,
	});

	if (shouldRegisterSubagentDone(denied, isInteractive)) registerDoneTool(pi, endRun);
}

// WARNING: the opt-in's module loads only on the opt-in, so the default child graph stays free of typebox and pi-tui; Pi awaits the load before the session starts.
export default async function (pi: ExtensionAPI) {
	installSubagentDone(pi);

	if (!childHelperOwnsSessionBash()) return;
	const registersTool = childHelperRegistersExecCommand(launchedDeniedTools());
	const sessionBash = installChildJobLifecycle(pi);

	if (!registersTool) return;
	const { default: installChildExecCommand } = await import("../jobs/command/child-exec-command.ts");

	installChildExecCommand(pi, sessionBash);
}
