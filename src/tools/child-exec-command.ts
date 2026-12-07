import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { removeSessionJobLogsAtEnd } from "../runtime/background-job-log-retention.ts";
import { stopBackgroundJobsAtSessionEnd } from "../runtime/background-jobs-session-end.ts";
import { isCoordinatorOnlyTurnStop } from "../runtime/coordinator-turn-stop.ts";
import { installDurableTurn, wakeDurableTurn } from "../runtime/durable-turn.ts";
import { onExitSignal } from "../runtime/exit-signals.ts";
import { resumeParentDelivery, suspendParentDelivery } from "../runtime/parent-delivery.ts";
import { watchEscapeForSteers } from "../runtime/steer-survives-escape.ts";
import { registerBackgroundCommandTool } from "./background-command.ts";
import { registerBackgroundExitRenderer } from "./background-exit-render.ts";
import { EXEC_COMMAND_TOOL_NAME } from "./tool-names.ts";

// WARNING: the job lifecycle pi-subagents' own session wiring gives exec_command (src/subagents.ts), for a child that opted in without loading it: no catalog, spawning tool or other registration.
export default function installChildExecCommand(pi: ExtensionAPI, warn: (message: string) => void = console.warn) {
	watchEscapeForSteers(pi);
	installDurableTurn(pi);
	registerBackgroundCommandTool(pi, (name) => name === EXEC_COMMAND_TOOL_NAME);
	registerBackgroundExitRenderer(pi);

	let ending: Promise<void> | undefined;
	let removeExitSignal: (() => void) | undefined;

	const end = () =>
		(ending ??= (async () => {
			wakeDurableTurn();
			await stopBackgroundJobsAtSessionEnd(warn);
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
}
