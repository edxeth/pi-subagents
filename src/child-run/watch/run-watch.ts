import type { RunningSubagent, SubagentResult } from "../../types.ts";
import { collectChildRunUsage } from "../child-run-usage.ts";
import { cleanupNoSessionSessionFile, removeEphemeralSessionWhenChildEnds } from "../ephemeral-session.ts";
import { discardDeclaredWait } from "../timeout/child-progress.ts";
import { detachedResult } from "./run-result.ts";

export type RunEnd = { kind: "detached" } | { kind: "result"; result: SubagentResult };

export async function watchRun(running: RunningSubagent, watchExit: (detached: AbortSignal) => Promise<RunEnd>) {
	const detach = new AbortController();
	let letGo = false;
	running.detachWatch = () => detach.abort();

	try {
		const end = await watchExit(detach.signal);

		if (end.kind === "detached") {
			letGo = true;

			return detachedResult(running);
		}

		discardDeclaredWait(running);

		return end.result;
	} finally {
		running.detachWatch = undefined;
		collectChildRunUsage(running);

		// WARNING: a detached child still runs and writes its session file; this process removes it only if it outlives the child.
		if (!letGo) cleanupNoSessionSessionFile(running);
		else if (running.noSession) removeEphemeralSessionWhenChildEnds(running.sessionFile, running.childProcess);
	}
}
