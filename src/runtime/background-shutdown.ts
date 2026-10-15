import { Type } from "typebox";
import { Value } from "typebox/value";
import type { RunningSubagent } from "../types.ts";
import type { ProcessGroupInspector } from "./process-group-liveness.ts";
import { TIMEOUT_KILL_CONFIRM_MS } from "./timeout-budget.ts";

const GROUP_POLL_MS = 25;

/**
 * Node emits `error` from `ChildProcess.kill` itself when the operating system
 * refuses a signal (EPERM, for a child that switched credentials). The error
 * names the `kill` syscall, which no spawn or channel failure does.
 */
const SIGNAL_REFUSED_SCHEMA = Type.Object({ syscall: Type.Literal("kill") });

/** True for the `error` a child emits when the operating system refused one of our signals. */
export function isRefusedSignalError(error: Error): boolean {
	return Value.Check(SIGNAL_REFUSED_SCHEMA, error);
}

interface GenerationTerminator {
	terminateBackgroundChildProcess(running: RunningSubagent, signal: NodeJS.Signals): void;
}

/**
 * Stop a background generation whose replacement or result must not overlap
 * live processes: SIGTERM now, SIGKILL after the grace, and a verdict at a
 * fixed deadline of grace plus confirmation.
 *
 * SIGKILL and the deadline run on timers, never behind a process-table scan.
 * A scan that fails slowly (a `ps` timeout) can therefore neither delay the
 * force kill nor push the verdict past its deadline. A group not proven
 * stopped by the deadline is recorded as an unconfirmed kill.
 *
 * Node emits `error` synchronously from a refused signal, and a replacement
 * being cancelled has no watcher to hear it. The helper therefore listens for
 * the length of the cleanup: a refused signal is not a stop and leaves the
 * group to the probe, the escalation and the deadline; any other error rejects
 * the cleanup. The listener is the helper's own, so listeners the caller
 * attached stay.
 */
export async function terminateBackgroundGeneration(
	running: RunningSubagent,
	runtime: GenerationTerminator,
	escalationMs: number,
	groupInspector: ProcessGroupInspector,
): Promise<void> {
	const child = running.childProcess;
	const pid = child?.pid;
	const unexpectedErrors: Error[] = [];

	const onError = (error: Error) => {
		if (!isRefusedSignalError(error)) unexpectedErrors.push(error);
	};

	let escalation: ReturnType<typeof setTimeout> | undefined;
	let giveUp: ReturnType<typeof setTimeout> | undefined;
	child?.on("error", onError);

	try {
		runtime.terminateBackgroundChildProcess(running, "SIGTERM");

		if (!pid) return;

		escalation = setTimeout(() => {
			if (!groupInspector.knownStopped(pid)) runtime.terminateBackgroundChildProcess(running, "SIGKILL");
		}, escalationMs);

		const deadline = new Promise<"deadline">((resolve) => {
			giveUp = setTimeout(() => resolve("deadline"), escalationMs + TIMEOUT_KILL_CONFIRM_MS);
		});

		while (true) {
			// oxlint-disable-next-line eslint/no-await-in-loop -- Polling: each scan follows the previous delay.
			const live = await Promise.race([groupInspector.mayHaveLiveMembers(pid), deadline]);

			if (unexpectedErrors.length > 0) throw unexpectedErrors[0];

			if (live === false) return;

			if (live === "deadline") {
				running.timeoutKillFailed = true;

				return;
			}

			// oxlint-disable-next-line eslint/no-await-in-loop -- Polling: each scan follows the previous delay.
			await Promise.race([new Promise((resolve) => setTimeout(resolve, GROUP_POLL_MS)), deadline]);
		}
	} finally {
		clearTimeout(escalation);
		clearTimeout(giveUp);
		child?.removeListener("error", onError);
	}
}
