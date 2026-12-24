import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { clearSubagentProgressSidecar, writeSubagentProgressSidecar } from "../session/progress-sidecar.ts";
import { parseTimeoutSeconds, PI_SUBAGENT_IDLE_TIMEOUT } from "./timeout-reminders.ts";

const PROGRESS_WRITE_INTERVAL_MS = 1000;

export function installChildProgressStamp(pi: ExtensionAPI, env: NodeJS.ProcessEnv = process.env) {
	const sessionFile = env.PI_SUBAGENT_SESSION;

	if (!sessionFile || parseTimeoutSeconds(env[PI_SUBAGENT_IDLE_TIMEOUT]) === null) return;
	let completedOutputs = 0;
	let lastWriteAt = Number.NEGATIVE_INFINITY;

	const recordCompletedOutput = () => {
		completedOutputs += 1;
		const now = Date.now();

		if (now - lastWriteAt < PROGRESS_WRITE_INTERVAL_MS) return;
		lastWriteAt = now;
		writeSubagentProgressSidecar(sessionFile, `${process.pid}:${completedOutputs}:${now}`);
	};

	pi.on("tool_execution_end", recordCompletedOutput);

	pi.on("message_end", (event) => {
		if (event.message.role === "assistant") recordCompletedOutput();
	});

	pi.on("session_shutdown", () => {
		clearSubagentProgressSidecar(sessionFile);
	});
}
