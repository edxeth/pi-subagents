import { traceSubagentLaunch } from "../trace.ts";
import { releaseSpawnWidthSlot } from "./spawn-width.ts";
import { closeSurface } from "../mux/io.ts";
import { signalChildGroup } from "../process/process-group-stop.ts";
import type { RunningSubagent } from "../types.ts";
import { clearSubagentShutdownTimer, widgetManager } from "./state.ts";

export type CloseRunningSurface = (running: RunningSubagent) => Promise<void>;

export async function closeRunningSurface(running: RunningSubagent) {
	if (!running.surface) return;
	closeSurface(running.surface);
	running.surface = undefined;
}

export async function stopChildProcesses(
	running: RunningSubagent,
	closeRunSurface: CloseRunningSurface = closeRunningSurface,
) {
	clearSubagentShutdownTimer(running);
	running.abortController?.abort();

	signalChildGroup(running, "SIGTERM");

	try {
		await closeRunSurface(running);
	} catch (error) {
		traceSubagentLaunch("subagent.stop.surface-close-failed", { id: running.id, error: String(error) });
	}

	releaseSpawnWidthSlot(running);
}

function cancelVerifiedRun(running: RunningSubagent, requestCancel: () => void, operator: boolean) {
	if (running.verifiedRunCancelDenied && !operator) {
		throw new Error(
			`Subagent "${running.name}" is a verified fan-out this session observes but is not an authorized ` +
				`recipient of (${running.verifiedRunId}). Cancel it from the /subagents overlay as the operator, ` +
				`or resume the run's originating session.`,
		);
	}

	try {
		requestCancel();
	} catch (error) {
		traceSubagentLaunch("subagent.stop.verified-run-cancel-failed", {
			id: running.id,
			runDir: running.verifiedRunDir,
			error: String(error),
		});
	}
}

export async function stopRunningSubagent(running: RunningSubagent, options: { operator?: boolean } = {}) {
	const { requestVerifiedRunCancel } = running;

	if (requestVerifiedRunCancel) cancelVerifiedRun(running, requestVerifiedRunCancel, options.operator === true);

	await stopChildProcesses(running);
	widgetManager.update();
}
