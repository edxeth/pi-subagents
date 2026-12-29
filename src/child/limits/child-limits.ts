import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { onDurableHoldStart, wakeDurableTurn } from "../../child-run/durable-turn.ts";
import {
	childOwnsSessionFile,
	childSessionFile,
	launchedRunStart,
	launchedTimeouts,
} from "../../launch-contract/child-launch-env.ts";
import { writeSubagentTimeoutSidecar } from "../../child-run/timeout/timeout-sidecar.ts";
import { childClockStepMs, idleLimitAt } from "../../launch-contract/limit-instants.ts";
import { parentMessageSink } from "../../messaging/parent-delivery.ts";
import type { AnswerWaits } from "../../messaging/questions/answer-wait.ts";
import { settledByInterrupt } from "../../messaging/run-interrupt.ts";
import { clearSubagentProgressSidecar } from "../../session/progress-sidecar.ts";
import { isOneShotMode } from "../../session/one-shot-mode.ts";
import { isVerifierAttemptSession } from "../../session/verifier-attempt-marker.ts";
import { createSignOfLife, type SignOfLife } from "../child-progress-stamp.ts";
import type { ExitSignal } from "../exit-signal.ts";
import { createIdleLimit } from "./idle-limit.ts";
import { type LimitClock, SYSTEM_LIMIT_CLOCK } from "./limit-clock.ts";
import { isLimitMessage, type LimitMessage } from "./limit-message.ts";
import { childLimitsState, startSessionState } from "./limits-state.ts";
import { SILENT_REQUESTS_WITH_SIGNS, stillLimitsBeforeCancel, trackRunActivity } from "./run-activity.ts";
import { createWholeRunLimit } from "./whole-run-limit.ts";

export interface ChildLimitsDeps {
	exitSignal: Pick<ExitSignal, "finish" | "fail">;
	waits: Pick<AnswerWaits, "deadlineOf">;
	closesWhenDone: () => boolean;
	recoversErrors: () => boolean;
	clock?: LimitClock;
}

const NO_SIGNS: SignOfLife = { activity() {}, sign() {} };

const MS_PER_SECOND = 1000;

// WARNING: ADR 0012: the subagent acts on its own limits here, in its own process; it uses neither the inbox nor the state file, so it also works with messaging and observation turned off.
export function installChildLimits(pi: ExtensionAPI, deps: ChildLimitsDeps) {
	const sessionFile = childSessionFile();
	const { timeoutSeconds, idleTimeoutSeconds, warnThreshold, blocksResume } = launchedTimeouts();

	if (!sessionFile || (timeoutSeconds === null && idleTimeoutSeconds === null)) return;

	if (isVerifierAttemptSession(sessionFile)) return;

	const clock = deps.clock ?? SYSTEM_LIMIT_CLOCK;
	const { now } = clock;
	const state = childLimitsState(now());
	const sink = parentMessageSink(pi);
	let ctx: ExtensionContext | undefined;
	let cancelTimer: (() => void) | undefined;
	let passing = false;
	let rendererLoaded = false;
	let stopHoldWatch: (() => void) | undefined;

	const signOfLife =
		idleTimeoutSeconds === null ? NO_SIGNS : createSignOfLife(sessionFile, now, () => state.signsWithheld);

	const wake = (message: LimitMessage) => sink.sendMessage(message, { triggerTurn: true, deliverAs: "steer" });
	const note = (message: LimitMessage) => pi.sendMessage(message, { triggerTurn: false });

	trackRunActivity(pi, state, {
		now,
		idleLimitMs: idleTimeoutSeconds === null ? undefined : idleTimeoutSeconds * MS_PER_SECOND,
		onActivity: () => signOfLife.activity(),
	});

	const idle =
		idleTimeoutSeconds === null
			? undefined
			: {
					dueAt: () => idleLimitAt(state.clockFrom, idleTimeoutSeconds),
					...createIdleLimit({
						pi,
						state,
						idleLimitSeconds: idleTimeoutSeconds,
						now,
						signOfLife,
						waits: deps.waits,
						closesWhenDone: deps.closesWhenDone,
						wake,
					}),
				};

	const wholeRun =
		timeoutSeconds === null
			? undefined
			: createWholeRunLimit(pi, {
					state,
					startedAt: launchedRunStart() ?? now(),
					timeoutSeconds,
					warnThreshold,
					now,
					recordVerdict() {
						if (childOwnsSessionFile()) return;

						writeSubagentTimeoutSidecar(sessionFile, {
							kind: "timeout",
							blocksResume,
							budget: { timeoutSeconds, idleTimeoutSeconds: idleTimeoutSeconds ?? undefined },
						});
					},
					exitSignal: deps.exitSignal,
					closesWhenDone: deps.closesWhenDone,
					recoversErrors: deps.recoversErrors,
					wake,
					note,
				});

	// WARNING: the renderer loads pi-tui, which the child's start must not pay for; without it Pi draws the message as plain text.
	async function loadRenderer(current: ExtensionContext) {
		if (rendererLoaded || current.mode !== "tui") return;
		rendererLoaded = true;

		try {
			const { registerLimitMessageRenderer } = await import("./limit-message-render.ts");

			registerLimitMessageRenderer(pi);
		} catch (error) {
			console.error(
				`[pi-subagents] the renderer of limit messages could not be loaded: ${error instanceof Error ? error.message : String(error)}`,
			);
		}
	}

	function arm() {
		cancelTimer?.();
		cancelTimer = undefined;

		if (!ctx) return;
		const nextAt = Math.min(idle?.dueAt() ?? Infinity, wholeRun?.nextAt(ctx) ?? Infinity);

		// WARNING: a pass that finds nothing due only arms the next step.
		if (Number.isFinite(nextAt)) {
			cancelTimer = clock.arm(
				() => void pass(),
				Math.min(Math.max(0, nextAt - now()), childClockStepMs(idleTimeoutSeconds)),
			);
		}
	}

	const idleDue = () => idle !== undefined && now() >= idle.dueAt();

	const wholeRunDue = (current: ExtensionContext) => now() >= (wholeRun?.nextAt(current) ?? Infinity);

	// WARNING: runs in a timer, where a throw would end the Pi process: a failure is reported, no sign of life is written, and the next limit tries again.
	async function pass() {
		const current = ctx;

		if (passing || !current) return;
		passing = true;

		try {
			if (idleDue() || wholeRunDue(current)) await loadRenderer(current);

			// WARNING: read again after the await: a reload or the session's end can have come meanwhile.
			if (!ctx) return;

			if (wholeRunDue(ctx)) wholeRun?.pass(ctx);

			if (idle && idleDue()) {
				state.clockFrom = now();
				await idle.passed(ctx);
			}
		} catch (error) {
			console.error(
				`[pi-subagents] acting on a time limit failed: ${error instanceof Error ? error.message : String(error)}`,
			);
		} finally {
			passing = false;
			arm();
		}
	}

	pi.on("session_start", async (event, startCtx) => {
		ctx = startCtx;

		if (event.reason === "reload") state.promptOpen = false;
		else startSessionState(state, now());

		stopHoldWatch?.();
		// WARNING: in the report phase nothing may hold the run open: jobs and subagents are being stopped, and the process ends after the report.
		stopHoldWatch = onDurableHoldStart(() => {
			if (state.report) wakeDurableTurn();
		});

		if (startCtx.sessionManager.getEntries().some(isLimitMessage)) await loadRenderer(startCtx);
		arm();
	});

	pi.on("agent_start", (_event, startCtx) => {
		ctx = startCtx;
		wholeRun?.runStarted(startCtx);

		if (wholeRunDue(startCtx)) void pass();
		else arm();
	});

	// WARNING: send inside this handler, as the parent's interrupt does (message-receiver.ts): sent earlier or later, a pi -p child exits without the message.
	pi.on("agent_settled", (event, settledCtx) => {
		state.inRun = false;
		const interrupt = settledByInterrupt(event);

		if (interrupt?.by === "limit") {
			const cameBack =
				idleTimeoutSeconds !== null && state.stillLimits > stillLimitsBeforeCancel(idleTimeoutSeconds * MS_PER_SECOND);

			if (state.silentRequests < SILENT_REQUESTS_WITH_SIGNS && !cameBack) {
				state.signsWithheld = false;
				signOfLife.sign();
			}

			pi.sendMessage(interrupt.message, { triggerTurn: true });

			if (interrupt.message === state.report?.message) return;
		}

		wholeRun?.settled(settledCtx, { aborted: event.aborted, interrupted: interrupt !== undefined });
	});

	// WARNING: a compaction outside a run has no settle that could send the message.
	pi.on("session_compact_failed", (_event, failedCtx) => {
		const message = state.cancelledCompaction;

		if (!message) return;
		state.cancelledCompaction = undefined;
		signOfLife.sign();

		if (isOneShotMode(failedCtx.mode) || deps.closesWhenDone()) wake(message);
		else note(message);
	});

	pi.on("session_shutdown", () => {
		cancelTimer?.();
		cancelTimer = undefined;
		stopHoldWatch?.();
		stopHoldWatch = undefined;
		ctx = undefined;

		if (idleTimeoutSeconds !== null) clearSubagentProgressSidecar(sessionFile);
	});
}
