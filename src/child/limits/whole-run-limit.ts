import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { durableTurnHolding } from "../../child-run/durable-turn.ts";
import { getPublishedRunningSubagentCount } from "../../child-run/nested-lifecycle.ts";
import { outstandingWork } from "../../child-run/outstanding-work.ts";
import { runningJobCount, runningJobsNotEnding } from "../../jobs/background-jobs.ts";
import { SESSION_JOBS } from "../../jobs/background-jobs-session-end.ts";
import { reportPhaseStartsAt, timeLimitAt } from "../../launch-contract/limit-instants.ts";
import { endOpenQuestion, openQuestion } from "../../messaging/questions/open-question.ts";
import { interruptPending } from "../../messaging/run-interrupt.ts";
import { isOneShotMode } from "../../session/one-shot-mode.ts";
import type { ExitSignal } from "../exit-signal.ts";
import { findLatestAssistantError } from "../run-error-recovery.ts";
import { abortRunForLimit, runningCalls } from "./idle-limit.ts";
import { isReportRequest, type LimitMessage } from "./limit-message.ts";
import type { ChildLimitsState } from "./limits-state.ts";
import { reportRequest, warningMessage } from "./limit-texts.ts";

const REFUSED_CALL =
	"Refused: this run is in its report phase, the last part of its time limit. No tool runs any more. Write your final report now.";

export interface WholeRunLimitDeps {
	state: ChildLimitsState;
	startedAt: number;
	timeoutSeconds: number;
	warnThreshold: number | null;
	now: () => number;
	recordVerdict: () => void;
	exitSignal: Pick<ExitSignal, "finish" | "fail">;
	closesWhenDone: () => boolean;
	recoversErrors: () => boolean;
	wake: (message: LimitMessage) => void;
	note: (message: LimitMessage) => void;
}

// WARNING: only the report is silenced and the run aborted here: closing panes, worktree captures and the wait for both stay with the session's end (src/child-run/shutdown.ts), which must still find these children in the registry.
function stopOwnSubagents() {
	const stopped: string[] = [];

	for (const child of outstandingWork.running.values()) {
		if (child.parentClosePolicy === "continue" || child.verifiedRunCancelDenied) continue;
		child.allowSteerDelivery = false;
		child.abortController?.abort();
		stopped.push(child.name);
	}

	return stopped;
}

async function stopOwnJobs() {
	try {
		await SESSION_JOBS.stopForExit();
	} catch (error) {
		console.error(
			`[pi-subagents] stopping background jobs for the report phase failed: ${error instanceof Error ? error.message : String(error)}`,
		);
	}
}

export function createWholeRunLimit(pi: ExtensionAPI, deps: WholeRunLimitDeps) {
	const { state, startedAt, timeoutSeconds, warnThreshold, now } = deps;
	const reportAt = reportPhaseStartsAt(startedAt, timeoutSeconds);
	const endAt = timeLimitAt(startedAt, timeoutSeconds);
	const warnAt = warnThreshold === null ? undefined : timeLimitAt(startedAt, (timeoutSeconds * warnThreshold) / 100);
	const factsNow = () => ({ now: now(), startedAt, reportAt, endAt });

	pi.on("tool_call", () => (state.report ? { block: true, reason: REFUSED_CALL } : undefined));

	// WARNING: a pi -p process between its runs has no turn left to start: what is due then waits for the next run's start.
	const reachable = (ctx: ExtensionContext) => state.inRun || !isOneShotMode(ctx.mode);

	function ask(ctx: ExtensionContext) {
		const { report } = state;

		// WARNING: a pending abort starts its own run at its settle; that run's start asks.
		if (!report || interruptPending()) return;
		report.asked = true;

		if (state.inRun && !durableTurnHolding() && state.calls.size > 0 && !ctx.isIdle()) {
			abortRunForLimit(state, ctx, report.message, now());
		} else deps.wake(report.message);
	}

	function startReportPhase(ctx: ExtensionContext) {
		const jobs = runningJobsNotEnding();
		const calls = runningCalls(state, now());
		const question = openQuestion()?.body;
		const request = (subagents: string[]) => reportRequest(factsNow(), { calls, jobs, subagents }, question);

		// WARNING: a question left open must not turn the report into "needs input", nor hold it for an answer (ADR 0006, the outcome rows of the report phase).
		endOpenQuestion();
		state.report = { message: request([]), asked: false, openQuestion: question };
		const subagents = stopOwnSubagents();

		if (subagents.length > 0) state.report.message = request(subagents);
		// WARNING: a parent that has exited cannot record that a limit ended this run, and a resume reads only this record (ADR 0012).
		deps.recordVerdict();
		// WARNING: ask before the jobs stop: the end of the last one ends a held run, which must find the request then.
		ask(ctx);
		void stopOwnJobs();
	}

	function warn() {
		state.warned = true;
		const ownWorkRuns = runningJobCount() > 0 || getPublishedRunningSubagentCount() > 0;
		const message = warningMessage(factsNow());

		if (!state.inRun && !(deps.closesWhenDone() && ownWorkRuns)) deps.note(message);
		else deps.wake(message);
	}

	const warnDueAt = () => (warnAt === undefined || state.warned || warnAt >= reportAt ? undefined : warnAt);

	return {
		nextAt(ctx: ExtensionContext) {
			if (state.report || !reachable(ctx)) return undefined;

			return Math.min(warnDueAt() ?? reportAt, reportAt);
		},
		pass(ctx: ExtensionContext) {
			if (state.report || !reachable(ctx)) return;

			if (now() >= reportAt) {
				startReportPhase(ctx);

				return;
			}

			const due = warnDueAt();

			if (due !== undefined && now() >= due) warn();
		},
		runStarted(ctx: ExtensionContext) {
			if (state.report?.asked === false) ask(ctx);
		},
		settled(ctx: ExtensionContext, end: { aborted: boolean; interrupted: boolean }) {
			const { report } = state;

			if (!report) return;
			const branch = ctx.sessionManager.getBranch();
			const asked = branch.findLastIndex(isReportRequest);

			if (asked === -1) {
				// WARNING: Escape clears the queue, the request with it: the operator then holds the session until the parent ends it at the time limit.
				if (end.interrupted) report.asked = false;
				else if (!end.aborted) deps.wake(report.message);

				return;
			}

			if (end.aborted) return;

			const error = findLatestAssistantError(
				branch.slice(asked).flatMap((entry) => (entry.type === "message" ? [entry.message] : [])),
			);

			if (!error) deps.exitSignal.finish(ctx, report.openQuestion);
			else if (!deps.recoversErrors()) deps.exitSignal.fail(ctx, error);
		},
	};
}
