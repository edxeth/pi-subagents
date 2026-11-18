import { createRenewingWorkReporter } from "../runtime/renewing-work-reporter.ts";
import { labelHerdrCoreTerminalAsync } from "./herdr-core.ts";

export const HERDR_CORE_WORK_LABEL = "pi-subagents.work.v1";

export const HERDR_CORE_JOBS_LABEL = "pi-subagents.jobs.v1";

const TTL_MS = 30_000;

type LabelCall = (terminal: string, assignments: string[]) => Promise<void>;

export function createHerdrCoreWorkReporter(
	ctx: { mode: string },
	environment: NodeJS.ProcessEnv = process.env,
	label: LabelCall = labelHerdrCoreTerminalAsync,
) {
	const terminal = environment.HC_TERMINAL_ID?.trim();

	if (ctx.mode !== "tui" || !terminal) return Promise.resolve(undefined);

	if (environment.PI_SUBAGENT_NAME && environment.PI_SUBAGENT_SURFACE !== terminal) return Promise.resolve(undefined);

	return Promise.resolve(
		createRenewingWorkReporter(
			(count, background, jobs) => {
				const expiresAt = Date.now() + TTL_MS;

				return label(terminal, [
					`${HERDR_CORE_WORK_LABEL}=${count > 0 ? `${count}:${background}:${expiresAt}` : ""}`,
					`${HERDR_CORE_JOBS_LABEL}=${jobs > 0 ? `${jobs}:${expiresAt}` : ""}`,
				]);
			},
			() => label(terminal, [`${HERDR_CORE_WORK_LABEL}=`, `${HERDR_CORE_JOBS_LABEL}=`]),
		),
	);
}
