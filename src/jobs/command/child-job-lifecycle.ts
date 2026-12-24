import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { listJobs } from "../background-jobs.ts";
import { stopBackgroundJobsAtSessionEnd } from "../background-jobs-session-end.ts";
import { isCoordinatorOnlyTurnStop } from "../../child-run/coordinator-turn-stop.ts";
import { installDurableTurn, wakeDurableTurn } from "../../child-run/durable-turn.ts";
import { onExitSignal } from "../../child-run/exit-signals.ts";
import { closeBashMoves } from "../foreground-bash-calls.ts";
import { resumeParentDelivery, suspendParentDelivery } from "../../messaging/parent-delivery.ts";
import { watchEscapeForSteers } from "../../messaging/steer-survives-escape.ts";
import { registerSessionBash } from "./session-bash.ts";

export interface ChildJobLifecycleOptions {
	warn?: (message: string) => void;
	exitRendererOnMove?: boolean;
}

// WARNING: the job lifecycle of a subagent that cannot spawn, with or without exec_command (ADR 0011): pi-subagents' own wiring (src/subagents.ts) gives it every other session. Typebox loads only with a job: the log removal at the end comes from its own import.
export function installChildJobLifecycle(pi: ExtensionAPI, options: ChildJobLifecycleOptions = {}) {
	const warn = options.warn ?? console.warn;

	watchEscapeForSteers(pi);
	installDurableTurn(pi);
	const sessionBash = registerSessionBash(pi, { exitRendererOnMove: options.exitRendererOnMove ?? true });

	let ending: Promise<void> | undefined;
	let removeExitSignal: (() => void) | undefined;

	// WARNING: the registry holds every job of the session, ended ones and those of an evaluation before /reload included, until the session's end clears it.
	const end = () =>
		(ending ??= (async () => {
			const jobsSeen = listJobs().length > 0;

			closeBashMoves();
			wakeDurableTurn();
			await stopBackgroundJobsAtSessionEnd(warn);

			if (!jobsSeen) return;
			const { removeSessionJobLogsAtEnd } = await import("../log/background-job-log-retention.ts");

			await removeSessionJobLogsAtEnd(warn);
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
