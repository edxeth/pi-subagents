import { createRenewingWorkReporter } from "../runtime/renewing-work-reporter.ts";
import type { WorkReporter } from "../runtime/work-reporting.ts";
import { labelHerdrCoreTerminalAsync } from "./herdr-core.ts";

/**
 * Delegated work on the reporting Pi's own herdr-core terminal, as `<count>:<background>:<expiresAtMs>`. No label
 * means no outstanding work. The Herdr app reads it from `terminals()` (README "herdr-core children").
 */
export const HERDR_CORE_WORK_LABEL = "pi-subagents.work.v1";

/** Readers ignore a label past its expiry, whatever stopped its renewal: labels have no TTL of their own. */
const TTL_MS = 30_000;

type LabelCall = (terminal: string, assignment: string) => Promise<void>;

/**
 * Open a reporter only in a TUI Pi that runs in its own herdr-core terminal. A headless child inherits its parent's
 * `HC_TERMINAL_ID`, and an interactive child names its own terminal in `PI_SUBAGENT_SURFACE`, so only a child whose
 * surface is that terminal reports. Needs no lookup, so it never rejects; failed writes are retried by the heartbeat.
 */
export function createHerdrCoreWorkReporter(
	ctx: { mode: string },
	environment: NodeJS.ProcessEnv = process.env,
	label: LabelCall = (terminal, assignment) => labelHerdrCoreTerminalAsync(terminal, [assignment]),
): Promise<WorkReporter | undefined> {
	const terminal = environment.HC_TERMINAL_ID?.trim();

	if (ctx.mode !== "tui" || !terminal) return Promise.resolve(undefined);

	if (environment.PI_SUBAGENT_NAME && environment.PI_SUBAGENT_SURFACE !== terminal) return Promise.resolve(undefined);

	return Promise.resolve(
		createRenewingWorkReporter(
			(count, background) =>
				label(terminal, `${HERDR_CORE_WORK_LABEL}=${count > 0 ? `${count}:${background}:${Date.now() + TTL_MS}` : ""}`),
			() => label(terminal, `${HERDR_CORE_WORK_LABEL}=`),
		),
	);
}
