import { isWrapUpRun, launchedRunStart, launchedTimeouts } from "../launch-contract/child-launch-env.ts";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { limitSpentAt } from "../child-run/timeout/timeout-budget.ts";
import { addPromptSection } from "../session/prompt-sections.ts";

export const TIME_BUDGET_SECTION = "subagent_time_budget";

const TIMEOUT_WRAP_UP_NOTICE =
	"Time-limit wrap-up mode is active. The parent interrupted the previous operation. Do not start or retry tools; return the best final report now.";

function formatTimeoutLaunchInstruction(
	timeoutSeconds: number | null,
	idleTimeoutSeconds: number | null,
	threshold: number,
	startedAt: number,
) {
	const started = new Date(startedAt).toISOString();
	const limits: string[] = [];

	if (timeoutSeconds) {
		const warningAt = new Date(limitSpentAt(startedAt, timeoutSeconds, threshold)).toISOString();
		const hardStopAt = new Date(limitSpentAt(startedAt, timeoutSeconds, 100)).toISOString();
		limits.push(
			`The whole-run limit is ${timeoutSeconds}s. The parent runtime will interrupt active work at ${threshold}% ` +
				`(${warningAt}) and hard-stop this invocation at ${hardStopAt}.`,
		);
	}

	if (idleTimeoutSeconds) {
		limits.push(
			`The no-output limit is ${idleTimeoutSeconds}s. Each message from you or completed tool result restarts it. ` +
				`The parent runtime will interrupt active work at ${threshold}% of any quiet interval.`,
		);
	}

	return [
		"Time-budget contract for this child sub-agent invocation:",
		`This logical run's clock started at ${started}. A process restart for wrap-up will not reset it.`,
		"Conversation inherited or forked when this child was launched consumed zero seconds of this run.",
		"The runtime timestamps and remaining-time messages are authoritative; do not infer elapsed time from transcript length.",
		...limits,
		"An interrupt at the warning threshold can cancel an active tool and restart this same session only to report committed work. Plan to finish executable work before that point.",
	].join(" ");
}

function readLaunchTimeoutContract() {
	const { timeoutSeconds, idleTimeoutSeconds, warnThreshold: threshold } = launchedTimeouts();

	if (threshold === null) return null;

	if (!timeoutSeconds && !idleTimeoutSeconds) return null;
	const startedAt = launchedRunStart() ?? Date.now();

	return formatTimeoutLaunchInstruction(timeoutSeconds, idleTimeoutSeconds, threshold, startedAt);
}

export function installSubagentTimeoutReminders(pi: ExtensionAPI) {
	const contract = readLaunchTimeoutContract();

	if (contract === null) return;
	const wrapUpMode = isWrapUpRun();

	const instructions = wrapUpMode ? `${contract}\n\n${TIMEOUT_WRAP_UP_NOTICE}` : contract;

	pi.on("before_agent_start", (event) => addPromptSection(event, TIME_BUDGET_SECTION, instructions));

	if (!wrapUpMode) return;
	pi.on("tool_call", () => ({
		block: true,
		reason: "Time-limit wrap-up mode only allows the final report; do not start or retry tools.",
	}));
}
