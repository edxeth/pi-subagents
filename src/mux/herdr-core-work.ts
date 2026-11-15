import { createRenewingWorkReporter } from "../runtime/renewing-work-reporter.ts";
import type { WorkReporter } from "../runtime/work-reporting.ts";
import { labelHerdrCoreTerminalAsync } from "./herdr-core.ts";

/**
 * Delegated work on the reporting Pi's own herdr-core terminal, as `<count>:<background>:<expiresAtMs>`. No label
 * means no outstanding work. The Herdr app reads it from `terminals()` (README "herdr-core children").
 */
export const HERDR_CORE_WORK_LABEL = "pi-subagents.work.v1";

/**
 * Running `background_command` jobs of the reporting Pi, on the same terminal as `<count>:<expiresAtMs>`. No label
 * means none. A label of its own, so readers of the work label see no change (README "Outstanding work label").
 */
export const HERDR_CORE_JOBS_LABEL = "pi-subagents.jobs.v1";

/** Readers ignore a label past its expiry, whatever stopped its renewal: labels have no TTL of their own. */
const TTL_MS = 30_000;

type LabelCall = (terminal: string, assignments: string[]) => Promise<void>;

/**
 * Open a reporter only in a TUI Pi that runs in its own herdr-core terminal. A headless child inherits its parent's
 * `HC_TERMINAL_ID`, and an interactive child names its own terminal in `PI_SUBAGENT_SURFACE`, so only a child whose
 * surface is that terminal reports. Needs no lookup, so it never rejects; failed writes are retried by the heartbeat.
 */
export function createHerdrCoreWorkReporter(
	ctx: { mode: string },
	environment: NodeJS.ProcessEnv = process.env,
	label: LabelCall = labelHerdrCoreTerminalAsync,
): Promise<WorkReporter | undefined> {
	const terminal = environment.HC_TERMINAL_ID?.trim();

	if (ctx.mode !== "tui" || !terminal) return Promise.resolve(undefined);

	if (environment.PI_SUBAGENT_NAME && environment.PI_SUBAGENT_SURFACE !== terminal) return Promise.resolve(undefined);

	return Promise.resolve(
		createRenewingWorkReporter(
			(count, background, jobs) => {
				const expiresAt = Date.now() + TTL_MS;

				// One herdr-core call writes both labels, so a reader never sees one of them from an older write.
				return label(terminal, [
					`${HERDR_CORE_WORK_LABEL}=${count > 0 ? `${count}:${background}:${expiresAt}` : ""}`,
					`${HERDR_CORE_JOBS_LABEL}=${jobs > 0 ? `${jobs}:${expiresAt}` : ""}`,
				]);
			},
			() => label(terminal, [`${HERDR_CORE_WORK_LABEL}=`, `${HERDR_CORE_JOBS_LABEL}=`]),
		),
	);
}
