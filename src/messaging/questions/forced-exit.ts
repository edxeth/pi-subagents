import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { flushChildState } from "../../child-state/child-state-recorder.ts";
import { STOP_ESCALATION_MS } from "../../jobs/background-job-group.ts";
import { type ForcedExitJobs, SESSION_JOBS } from "../../jobs/background-jobs-session-end.ts";

const FORCED_EXIT_DELAY_MS = 750;

const STOP_CONFIRMATION_MARGIN_MS = 3000;

export const JOB_STOP_BACKSTOP_MS = STOP_ESCALATION_MS + STOP_CONFIRMATION_MARGIN_MS;

export interface ForcedExitDeps {
	jobs?: ForcedExitJobs;
	exit?: (code: number) => void;
}

export function createForcedExit(pi: ExtensionAPI, deps: ForcedExitDeps, startsSuppressed: boolean) {
	const jobs = deps.jobs ?? SESSION_JOBS;
	const exitProcess = deps.exit ?? ((code: number) => process.exit(code));
	let timer: ReturnType<typeof setTimeout> | undefined;
	let suppressed = startsSuppressed;

	function exitUnlessSuppressed() {
		if (suppressed) return;
		// WARNING: no session_shutdown precedes a forced exit; the state file gets its last write here.
		flushChildState(pi);
		exitProcess(0);
	}

	async function stopJobsAndExit() {
		const backstop = setTimeout(exitUnlessSuppressed, JOB_STOP_BACKSTOP_MS);
		timer = backstop;

		try {
			await jobs.stopForExit();
		} catch (error) {
			const reason = error instanceof Error ? error.message : String(error);
			console.error(`[pi-subagents] stopping background jobs before the forced exit failed: ${reason}`);
		} finally {
			clearTimeout(backstop);

			if (timer === backstop) timer = undefined;
		}

		if (suppressed) jobs.reopen();
		exitUnlessSuppressed();
	}

	function arm() {
		timer ??= setTimeout(() => {
			timer = undefined;

			if (!suppressed && jobs.any()) void stopJobsAndExit();
			else exitUnlessSuppressed();
		}, FORCED_EXIT_DELAY_MS);
	}

	return {
		arm,
		suppressed: () => suppressed,
		suppress() {
			suppressed = true;
			clearTimeout(timer);
			timer = undefined;
		},
		allow() {
			suppressed = false;
		},
	};
}
