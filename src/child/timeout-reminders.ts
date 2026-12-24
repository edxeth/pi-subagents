import { isWrapUpRun, launchedRunStart, launchedTimeouts } from "../launch/child-launch-env.ts";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import type { SubagentTimeoutKind } from "../types.ts";
import { rendersFromPromptOptions } from "./child-system-prompt.ts";

export const TIME_BUDGET_SECTION = "subagent_time_budget";

const TIMEOUT_WRAP_UP_NOTICE =
	"Time-limit wrap-up mode is active. The parent interrupted the previous operation. Do not start or retry tools; return the best final report now.";

export function formatTimeoutWarning(kind: SubagentTimeoutKind, budgetSeconds: number, spentSeconds: number) {
	const remaining = Math.max(0, budgetSeconds - spentSeconds);

	const clockOrigin =
		"This clock belongs to the current logical sub-agent run. A process restart for wrap-up does not reset it. " +
		"Conversation inherited or forked when the original child was launched consumed zero seconds of it. " +
		"The elapsed and remaining values below are authoritative; do not infer time from the transcript. ";

	if (kind === "idle-timeout") {
		return (
			clockOrigin +
			`Idle limit: you have produced no output for ${spentSeconds}s, and your limit is ${budgetSeconds}s ` +
			`without output. About ${remaining}s remain. ` +
			"Output means a message from you or a completed tool result. Time spent inside one long tool call counts as silence until that result exists. " +
			"At the limit the system stops you, and work you did not report is lost. " +
			"If you wait for something that will not finish, stop waiting. " +
			"Report what you have now, even if it is incomplete."
		);
	}

	return (
		clockOrigin +
		`Time limit: you have been running for ${spentSeconds}s, and your limit is ${budgetSeconds}s ` +
		`for this whole run. About ${remaining}s remain. ` +
		"At the limit the system stops you, and work you did not report is lost. " +
		"Stop taking on new work. Report your result now, even if it is incomplete."
	);
}

function formatTimeoutLaunchInstruction(
	timeoutSeconds: number | null,
	idleTimeoutSeconds: number | null,
	threshold: number,
	startedAt: number,
) {
	const started = new Date(startedAt).toISOString();
	const limits: string[] = [];

	if (timeoutSeconds) {
		const warningAt = new Date(startedAt + (timeoutSeconds * 1000 * threshold) / 100).toISOString();
		const hardStopAt = new Date(startedAt + timeoutSeconds * 1000).toISOString();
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

	pi.on("before_agent_start", (event) => {
		if (rendersFromPromptOptions(event)) {
			event.systemPromptOptions.sections[TIME_BUDGET_SECTION] = instructions;

			return undefined;
		}

		return { systemPrompt: `${event.systemPrompt}\n\n${instructions}` };
	});

	if (!wrapUpMode) return;
	pi.on("tool_call", () => ({
		block: true,
		reason: "Time-limit wrap-up mode only allows the final report; do not start or retry tools.",
	}));
}
