/**
 * Whether the process that launched or resumed this child still runs (ADR
 * 0006, "Questions", check 4: "a parent with no running process"). The
 * launching process passes its pid in `PI_SUBAGENT_PARENT_PID` at launch,
 * resume and the timeout wrap-up restart (`parentIdentityEnv` in
 * `message-rules.ts`), next to its inbox. Presence comes from process
 * liveness, never from a heartbeat or a missing receipt: a parent that is busy
 * without a run (a compaction) is alive and keeps its child's question.
 *
 * This is the evidence only when the tree directory has no record of the
 * parent (`parent-presence.ts`): with a record, a later process of the same
 * parent session (a resume, or a process that took the session over) knows
 * this child through the directory and can answer it. A pid that the system reused for an
 * unrelated process reads as alive; the question then waits in the inbox, and
 * the open-question check at the end of the run still delivers it in the
 * "needs input" outcome.
 *
 * Typebox-free: it runs in the child extension graph.
 */

const PI_SUBAGENT_PARENT_PID = "PI_SUBAGENT_PARENT_PID";

/** The launching process's pid, for the child's environment. */
export function parentProcessEnv() {
	return { [PI_SUBAGENT_PARENT_PID]: String(process.pid) };
}

/**
 * True only on positive evidence that the launching process has exited: its
 * pid is known and the system reports no such process. Undefined or malformed
 * values (a launch from before the variable) are not evidence.
 */
export function parentProcessGone(env: NodeJS.ProcessEnv): boolean {
	const value = env[PI_SUBAGENT_PARENT_PID];

	if (value === undefined || !/^[1-9]\d*$/.test(value)) return false;

	try {
		// Signal 0 checks existence and permission without delivering anything.
		process.kill(Number(value), 0);

		return false;
	} catch (error) {
		// EPERM: the process exists under another user.
		if (error instanceof Error && "code" in error && error.code === "ESRCH") return true;

		if (error instanceof Error && "code" in error && error.code === "EPERM") return false;

		throw new Error(`Checking the parent process ${value} failed: ${String(error)}`, { cause: error });
	}
}
