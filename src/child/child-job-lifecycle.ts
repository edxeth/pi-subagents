import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { listJobs } from "../jobs/background-jobs.ts";
import { stopBackgroundJobsAtSessionEnd } from "../jobs/background-jobs-session-end.ts";
import { isCoordinatorOnlyTurnStop } from "../child-run/coordinator-turn-stop.ts";
import { installDurableTurn, wakeDurableTurn } from "../child-run/durable-turn.ts";
import { onExitSignal } from "../process/exit-signals.ts";
import { resumeParentDelivery, suspendParentDelivery } from "../messaging/parent-delivery.ts";
import { watchEscapeForSteers } from "../messaging/steer-survives-escape.ts";
import { childHelperRegistersExecCommand } from "../jobs/command/child-exec-command-owner.ts";
import { launchedDeniedTools } from "../launch-contract/child-launch-env.ts";
import { registerSessionBash } from "../jobs/command/session-bash.ts";

// WARNING: the job lifecycle of a subagent that cannot spawn, with or without exec_command (ADR 0011): pi-subagents' own wiring (src/subagents.ts) gives it every other session. Typebox loads only with a job: the log removal at the end comes from its own import.
export function installChildJobLifecycle(pi: ExtensionAPI) {
	watchEscapeForSteers(pi);
	installDurableTurn(pi);
	// WARNING: exec_command registers the exit renderer itself (child-exec-command.ts); without it, the renderer loads at the first move.
	const exitRendererOnMove = !childHelperRegistersExecCommand(launchedDeniedTools());
	const sessionBash = registerSessionBash(pi, { exitRendererOnMove });

	let ending: Promise<void> | undefined;
	let removeExitSignal: (() => void) | undefined;

	// WARNING: the registry holds every job of the session, ended ones and those of an evaluation before /reload included, until the session's end clears it.
	const end = () =>
		(ending ??= (async () => {
			const jobsSeen = listJobs().length > 0;

			wakeDurableTurn();
			await stopBackgroundJobsAtSessionEnd();

			if (!jobsSeen) return;
			const { removeSessionJobLogsAtEnd } = await import("../jobs/log/background-job-log-retention.ts");

			await removeSessionJobLogsAtEnd(console.warn);
		})());

	pi.on("session_start", (_event, ctx) => {
		ending = undefined;
		resumeParentDelivery(pi);
		removeExitSignal?.();
		removeExitSignal = onExitSignal(ctx.mode, () => {
			void end();
		});
	});

	pi.on("session_shutdown", async (event) => {
		if (isCoordinatorOnlyTurnStop(event)) return;
		removeExitSignal?.();
		removeExitSignal = undefined;

		if (event.reason === "reload") {
			suspendParentDelivery(pi);

			return;
		}

		await end();
	});

	return sessionBash;
}
