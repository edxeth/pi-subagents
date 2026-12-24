import { Type } from "typebox";
import { Value } from "typebox/value";
import type { RunningSubagent } from "../types.ts";
import type { ProcessGroupInspector } from "./process-group-liveness.ts";
import { TIMEOUT_KILL_CONFIRM_MS } from "../child-run/timeout/timeout-budget.ts";

const GROUP_POLL_MS = 25;

const SIGNAL_REFUSED_SCHEMA = Type.Object({ syscall: Type.Literal("kill") });

export function isRefusedSignalError(error: Error) {
	return Value.Check(SIGNAL_REFUSED_SCHEMA, error);
}

interface GenerationTerminator {
	terminateBackgroundChildProcess(running: RunningSubagent, signal: NodeJS.Signals): void;
}

export async function terminateBackgroundGeneration(
	running: RunningSubagent,
	runtime: GenerationTerminator,
	escalationMs: number,
	groupInspector: ProcessGroupInspector,
) {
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
