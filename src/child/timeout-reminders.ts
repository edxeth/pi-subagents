import {
	childAutoExits,
	childSessionFile,
	isInteractiveChild,
	launchedRunStart,
	launchedTimeouts,
} from "../launch-contract/child-launch-env.ts";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { reportPhaseStartsAt, timeLimitAt } from "../launch-contract/limit-instants.ts";
import { addPromptSection } from "../session/prompt-sections.ts";
import { isVerifierAttemptSession } from "../session/verifier-attempt-marker.ts";
import { formatElapsed } from "../text/elapsed-format.ts";

export const TIME_BUDGET_SECTION = "subagent_time_budget";

function clockTime(at: number) {
	return new Date(at).toISOString();
}

function wholeRunLines(startedAt: number, timeoutSeconds: number) {
	return [
		`- Whole run: ${formatElapsed(timeoutSeconds)}, from ${clockTime(startedAt)} to ${clockTime(timeLimitAt(startedAt, timeoutSeconds))}. Conversation from before this run used none of it.`,
		`- Every tool works until the report phase starts at ${clockTime(reportPhaseStartsAt(startedAt, timeoutSeconds))}. Then the runtime stops your running calls, background jobs and subagents, refuses further tool calls, and asks for your final report. This session ends after the report. Save or commit work before that time.`,
	];
}

// WARNING: the runtime wakes only a session that ends by itself about its jobs (limits/idle-limit.ts), so only that one is told so.
function jobLine() {
	if (isInteractiveChild() && !childAutoExits()) return "It leaves your background jobs alone once your run is over.";

	return "It also wakes you when only background jobs are left. At the third wake-up about a job without a time limit of its own, it stops the job: a silent one, and also one that prints if you have no exec_command tool to stop it yourself.";
}

function idleLines(idleTimeoutSeconds: number) {
	return [
		`- Without activity: ${formatElapsed(idleTimeoutSeconds)}. Your messages, the start and end of a tool call, and output of a running call count as activity; output of a background job does not.`,
		`- When it passes, the runtime does not end you. It moves a silent bash command to a background job, or stops another silent call, and tells you what it did; you decide how to go on. ${jobLine()} A long command is fine: start it as a background job or let it move.`,
		"- Waiting for a person, for your parent's answer or for your own subagents is never cut short by this limit.",
	];
}

function readTimeLimits() {
	const { timeoutSeconds, idleTimeoutSeconds } = launchedTimeouts();
	const sessionFile = childSessionFile();

	if (sessionFile !== undefined && isVerifierAttemptSession(sessionFile)) return undefined;

	const lines = [
		...(timeoutSeconds === null ? [] : wholeRunLines(launchedRunStart() ?? Date.now(), timeoutSeconds)),
		...(idleTimeoutSeconds === null ? [] : idleLines(idleTimeoutSeconds)),
	];

	return lines.length === 0 ? undefined : ["Time limits of this run:", ...lines].join("\n");
}

export function installSubagentTimeoutReminders(pi: ExtensionAPI) {
	const limits = readTimeLimits();

	if (limits === undefined) return;

	pi.on("before_agent_start", (event) => addPromptSection(event, TIME_BUDGET_SECTION, limits));
}
