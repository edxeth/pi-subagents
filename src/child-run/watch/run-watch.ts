import { collectChildRunUsage } from "../../observe/child-run-usage.ts";
import { removeEphemeralSessionWhenChildEnds } from "../../session/ephemeral-session.ts";
import type { RunningSubagent, SubagentResult } from "../../types.ts";
import { discardDeclaredWait } from "../timeout/child-progress.ts";
import { wrapUpRestartDue } from "../timeout/timeout-budget.ts";
import { startTimeoutWrapUpWithinDeadline } from "../timeout/timeout-restart.ts";
import { cancelledResult, detachedResult, limitStopResult, wrapUpStartupFailureResult } from "./run-result.ts";

export interface RunWatchRuntime {
	cleanupNoSessionSessionFile(running: RunningSubagent): void;
	restartForTimeoutWrapUp(running: RunningSubagent, signal: AbortSignal): Promise<void>;
}

export type GenerationOutcome = { kind: "restart" } | { kind: "detached" } | { kind: "result"; result: SubagentResult };

interface GenerationEnd {
	childAsked: boolean;
	processesMayRun: boolean;
	result(): SubagentResult;
}

export interface Generation {
	cancelled: AbortSignal;
	detached: AbortSignal;
	// WARNING: call it in the same step that sees the end: a cancellation that arrives later must not change the outcome.
	end: (seen: GenerationEnd) => GenerationOutcome;
}

export interface ExitObserver {
	watchGeneration(generation: Generation): Promise<GenerationOutcome>;
	stopStarted(): Promise<void>;
	detachesDuringRestart: boolean;
}

const UNCONFIRMED_GROUP_STOP_MESSAGE =
	"the interrupted child's process group could not be confirmed stopped, so no replacement was started.";

type RestartOutcome = { kind: "started" } | { kind: "result"; result: SubagentResult };

async function restartForWrapUp(
	running: RunningSubagent,
	runtime: RunWatchRuntime,
	cancelled: AbortSignal,
	detached: AbortSignal,
	observer: ExitObserver,
) {
	try {
		const restart = await startTimeoutWrapUpWithinDeadline(running, cancelled, {
			restart: (current, signal) => runtime.restartForTimeoutWrapUp(current, signal),
			stopStarted: () => observer.stopStarted(),
			handedOff: detached,
		});

		if (restart.kind === "started") return restart;

		return {
			kind: "result",
			result: restart.kind === "timedOut" ? limitStopResult(running, restart.expiry) : cancelledResult(running),
		} satisfies RestartOutcome;
	} catch (error) {
		return {
			kind: "result",
			result: wrapUpStartupFailureResult(running, error instanceof Error ? error.message : String(error)),
		} satisfies RestartOutcome;
	}
}

function untilDetached(signal: AbortSignal) {
	return new Promise<{ kind: "detached" }>((resolve) => {
		if (signal.aborted) resolve({ kind: "detached" });
		else signal.addEventListener("abort", () => resolve({ kind: "detached" }), { once: true });
	});
}

// WARNING: a detached child still runs and writes its session file; this process removes it only if it outlives the child.
function leaveEphemeralSessionToChild(
	running: RunningSubagent,
	runtime: RunWatchRuntime,
	restart: Promise<RestartOutcome> | undefined,
) {
	if (!restart) {
		removeEphemeralSessionWhenChildEnds(running.sessionFile, running.childProcess);

		return;
	}

	void restart.then((outcome) =>
		outcome.kind === "started"
			? removeEphemeralSessionWhenChildEnds(running.sessionFile, running.childProcess)
			: runtime.cleanupNoSessionSessionFile(running),
	);
}

export async function watchRun(
	running: RunningSubagent,
	runtime: RunWatchRuntime,
	cancelled: AbortSignal,
	observer: ExitObserver,
) {
	// WARNING: one detach for the whole watch: a parent exit during a wrap-up restart must not let the next generation arm.
	const detach = new AbortController();
	const detached = detach.signal;
	let letGo = false;
	let handedOffRestart: Promise<RestartOutcome> | undefined;

	const generation: Generation = {
		cancelled,
		detached,
		end(seen) {
			if (!wrapUpRestartDue(running, cancelled, seen.childAsked)) return { kind: "result", result: seen.result() };

			return seen.processesMayRun
				? { kind: "result", result: wrapUpStartupFailureResult(running, UNCONFIRMED_GROUP_STOP_MESSAGE) }
				: { kind: "restart" };
		},
	};

	try {
		while (true) {
			running.detachWatch = () => detach.abort();
			// oxlint-disable-next-line eslint/no-await-in-loop -- Each generation must finish before the next restart decision.
			const outcome = await observer.watchGeneration(generation);

			if (outcome.kind === "detached") {
				letGo = true;

				return detachedResult(running);
			}

			discardDeclaredWait(running);

			if (outcome.kind === "result") return outcome.result;

			if (cancelled.aborted) return cancelledResult(running);

			if (!observer.detachesDuringRestart) running.detachWatch = undefined;

			const restarting = restartForWrapUp(running, runtime, cancelled, detached, observer);
			// oxlint-disable-next-line eslint/no-await-in-loop -- The wrap-up restart must settle before the next generation is watched.
			const restart = await Promise.race([restarting, untilDetached(detached)]);

			if (restart.kind === "detached") {
				letGo = true;
				handedOffRestart = restarting;

				return detachedResult(running);
			}

			if (restart.kind === "result") return restart.result;

			running.timeoutWrapUpMode = true;
		}
	} finally {
		running.detachWatch = undefined;
		// WARNING: every generation's report at once, last: an old pane whose close failed can still write its own.
		collectChildRunUsage(running);

		if (!letGo) runtime.cleanupNoSessionSessionFile(running);
		else if (running.noSession) leaveEphemeralSessionToChild(running, runtime, handedOffRestart);
	}
}
