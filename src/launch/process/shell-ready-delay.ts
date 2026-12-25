const SHELL_READY_DELAY_ENV = "PI_SUBAGENT_SHELL_READY_DELAY_MS";

const DEFAULT_SHELL_READY_DELAY_MS = 500;

export function getShellReadyDelayMs() {
	const raw = process.env[SHELL_READY_DELAY_ENV];
	const parsed = raw ? Number.parseInt(raw, 10) : Number.NaN;

	return Number.isFinite(parsed) && parsed >= 0 ? parsed : DEFAULT_SHELL_READY_DELAY_MS;
}
