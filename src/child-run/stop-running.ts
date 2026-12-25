import { traceSubagentLaunch } from "../launch/process/trace.ts";
import { releaseSpawnWidthSlot } from "../launch/spawn-width.ts";
import { closeSurface } from "../mux/io.ts";
import { signalChildGroup } from "../process/process-group-stop.ts";
import type { RunningSubagent } from "../types.ts";
import { requestVerifiedRunCancel } from "../vf/run/client.ts";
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

function cancelVerifiedRun(running: RunningSubagent, runDir: string, operator: boolean) {
	if (running.verifiedRunCancelDenied && !operator) {
		throw new Error(
			`Subagent "${running.name}" is a verified fan-out this session observes but is not an authorized ` +
				`recipient of (${running.verifiedRunId}). Cancel it from the /subagents overlay as the operator, ` +
				`or resume the run's originating session.`,
		);
	}

	try {
		requestVerifiedRunCancel(runDir);
	} catch (error) {
		traceSubagentLaunch("subagent.stop.verified-run-cancel-failed", { id: running.id, runDir, error: String(error) });
	}
}

export async function stopRunningSubagent(running: RunningSubagent, options: { operator?: boolean } = {}) {
	if (running.verifiedRunDir) cancelVerifiedRun(running, running.verifiedRunDir, options.operator === true);

	await stopChildProcesses(running);
	widgetManager.update();
}
