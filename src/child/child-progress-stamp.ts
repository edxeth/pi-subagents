import { childSessionFile, launchedIdleTimeout } from "../launch-contract/child-launch-env.ts";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import {
	clearSubagentProgressSidecar,
	encodeProgressStamp,
	writeSubagentProgressSidecar,
} from "../session/progress-sidecar.ts";

const PROGRESS_WRITE_INTERVAL_MS = 1000;

export function installChildProgressStamp(pi: ExtensionAPI) {
	const sessionFile = childSessionFile();

	if (!sessionFile || launchedIdleTimeout() === null) return;
	let completedOutputs = 0;
	let lastWriteAt = Number.NEGATIVE_INFINITY;

	const recordCompletedOutput = () => {
		completedOutputs += 1;
		const now = Date.now();

		if (now - lastWriteAt < PROGRESS_WRITE_INTERVAL_MS) return;
		lastWriteAt = now;
		writeSubagentProgressSidecar(sessionFile, encodeProgressStamp(completedOutputs, now));
	};

	pi.on("tool_execution_end", recordCompletedOutput);

	pi.on("message_end", (event) => {
		if (event.message.role === "assistant") recordCompletedOutput();
	});

	pi.on("session_shutdown", () => {
		clearSubagentProgressSidecar(sessionFile);
	});
}
