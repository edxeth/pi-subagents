import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { clearSubagentProgressSidecar, writeSubagentProgressSidecar } from "../session/progress-sidecar.ts";
import { parseTimeoutSeconds, PI_SUBAGENT_IDLE_TIMEOUT } from "./timeout-reminders.ts";

/** Minimum gap between two stamp writes; a script can complete many calls in a second. */
const PROGRESS_WRITE_INTERVAL_MS = 1000;

/**
 * Record the child's own completed output for the parent's idle clock.
 *
 * The parent cannot always see that output in the session file: an ephemeral
 * `no-session` child has no file, and a tool that runs other tools (codemode,
 * or an adapter's `exec` tool) writes no transcript entry until it returns.
 * So the child updates the progress sidecar whenever it finishes an assistant
 * message or any tool call, nested or top-level. Messages from other roles are
 * not counted: a user-role message is a prompt or steer the runtime sent to the
 * child, not its work. Nothing is written while a call is still running, so a
 * hung call keeps spending the idle budget.
 *
 * Only children with an idle budget record anything. The stamp names this
 * process, so a restarted child never repeats the stamp an earlier process left
 * behind.
 */
export function installChildProgressStamp(pi: ExtensionAPI, env: NodeJS.ProcessEnv = process.env): void {
	const sessionFile = env.PI_SUBAGENT_SESSION;

	if (!sessionFile || parseTimeoutSeconds(env[PI_SUBAGENT_IDLE_TIMEOUT]) === null) return;
	let completedOutputs = 0;
	let lastWriteAt = Number.NEGATIVE_INFINITY;

	const recordCompletedOutput = () => {
		completedOutputs += 1;
		const now = Date.now();

		if (now - lastWriteAt < PROGRESS_WRITE_INTERVAL_MS) return;
		lastWriteAt = now;
		writeSubagentProgressSidecar(sessionFile, `${process.pid}:${completedOutputs}`);
	};

	pi.on("tool_execution_end", recordCompletedOutput);

	pi.on("message_end", (event) => {
		if (event.message.role === "assistant") recordCompletedOutput();
	});

	pi.on("session_shutdown", () => {
		clearSubagentProgressSidecar(sessionFile);
	});
}
