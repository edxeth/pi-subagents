import type { CustomMessageEntry } from "@earendil-works/pi-coding-agent";
import { type Static, type TSchema, Type } from "typebox";
import { Value } from "typebox/value";
import { formatFinalContextUsage, formatResumableSessionRef, formatSessionRef } from "./final-context-usage.ts";
import { isJsonObject, type JsonValue, parseJson, readJsonNumber, readJsonString } from "../session/session-json.ts";
import { formatElapsed } from "../text/elapsed-format.ts";
import { quotedOperatorNote } from "../text/operator-note.ts";
import type {
	CompletedSubagentResult,
	OperatorStop,
	RunningSubagent,
	SubagentCompletionStatus,
	SubagentResult,
	SubagentTimeoutKind,
} from "../types.ts";
import { deliverWorktreeNote, withWorktreeNote } from "../worktree/lifecycle/worktree-delivery.ts";
import { formatBackgroundHostFallbackNote } from "./background-host-note.ts";
import { isAsyncRun } from "./outstanding-work.ts";
import { hasRealSubagentOutput } from "./state.ts";
import {
	formatReportPhaseFailureNote,
	formatReportPhaseOutcome,
	formatTimeoutOutcome,
	formatUnconfirmedResumeCaution,
	formatUnconfirmedStopWarning,
	getTimeoutResultDetails,
	getUnconfirmedStopDetails,
} from "./timeout/timeout-messages.ts";

export const SUBAGENT_RESULT_MESSAGE_TYPE = "subagent_result";

export const SUBAGENT_PING_MESSAGE_TYPE = "subagent_ping";

type OutcomeVerdict = "completed" | "failed" | "was cancelled" | "was stopped by the operator";

type CompletedRunDetails = Pick<
	CompletedSubagentResult,
	| "id"
	| "name"
	| "agent"
	| "mode"
	| "status"
	| "deliveryState"
	| "parentClosePolicy"
	| "async"
	| "exitCode"
	| "elapsed"
	| "outputTokens"
	| "contextTokens"
	| "contextWindow"
	| "sessionFile"
	| "deliveryId"
	| "errorMessage"
	| "summarySource"
> &
	ReturnType<typeof getTimeoutResultDetails> & { stoppedByOperator?: true };

export function isCompletionStatus(status: string | undefined): status is SubagentCompletionStatus {
	return status === "completed" || status === "failed" || status === "cancelled";
}

interface RunHeaderFacts {
	name: string;
	elapsed: string;
	exitCode: number;
}

function completedHeader({ name, elapsed }: RunHeaderFacts) {
	return `Sub-agent "${name}" completed (${elapsed}).\n\n`;
}

function endedHeader({ name, elapsed, exitCode }: RunHeaderFacts, verdict: OutcomeVerdict) {
	return `Sub-agent "${name}" ${verdict} after ${elapsed} (exit ${exitCode}).\n\n`;
}

function providerFailureHeader({ name, elapsed }: RunHeaderFacts) {
	return `Sub-agent "${name}" failed after ${elapsed} (provider/agent error — auto-retry exhausted).\n\n`;
}

export function stripRunHeader(text: string, facts: RunHeaderFacts) {
	// WARNING: "failed (exit code N)" is the header in sessions saved by the first releases; no current producer writes it.
	const firstReleaseHeader = `Sub-agent "${facts.name}" failed (exit code ${facts.exitCode}).\n\n`;

	return [
		completedHeader(facts),
		firstReleaseHeader,
		endedHeader(facts, "failed"),
		endedHeader(facts, "was stopped by the operator"),
		providerFailureHeader(facts),
	].reduce((rest, header) => rest.replace(header, ""), text);
}

interface CompletedRunReport {
	text: string;
	summary: string;
	details: CompletedRunDetails;
}

function headerFacts({ name, elapsed, exitCode }: CompletedSubagentResult) {
	return { name, elapsed: formatElapsed(elapsed), exitCode } satisfies RunHeaderFacts;
}

function formatProviderFailure(completed: CompletedSubagentResult) {
	const body = hasRealSubagentOutput(completed)
		? `Last output before the failure (may be incomplete — verify before trusting):\n\n${completed.summary}`
		: completed.contextExhausted
			? "The subagent did not produce a result, and its context window is spent. " +
				"A fresh subagent is usually better than resuming this session."
			: "The subagent did not produce a result. You can retry by launching a new " +
				"subagent or resume the session with subagent_resume.";

	return `${providerFailureHeader(headerFacts(completed))}Error: ${completed.errorMessage}\n\n${body}`;
}

function hasTimedOut(
	completed: CompletedSubagentResult,
): completed is CompletedSubagentResult & { timedOut: SubagentTimeoutKind } {
	return completed.timedOut !== undefined;
}

function stoppedByOperator({ operatorStop, status }: CompletedSubagentResult) {
	return operatorStop !== undefined && status === "cancelled";
}

// WARNING: always said, also without a note: a parent that only reads "cancelled" takes the stop for a fault and launches the child again.
export function operatorStopText(
	stop: OperatorStop | undefined,
	when: "said-in-header" | "stopped" | "requested" | "as-it-ended",
) {
	if (stop === undefined) return "";

	const what = {
		"said-in-header": "",
		stopped: " The operator stopped it.",
		requested: " The operator asked to stop it.",
		"as-it-ended": " The operator asked to stop it as it ended.",
	}[when];

	return `${what}${quotedOperatorNote(stop.note)} Do not launch or resume it again unless asked.`;
}

function formatOutcome(completed: CompletedSubagentResult, verdict: OutcomeVerdict) {
	const { endedInReportPhase, summary } = completed;

	if (stoppedByOperator(completed)) return endedHeader(headerFacts(completed), "was stopped by the operator") + summary;

	if (hasTimedOut(completed)) return formatTimeoutOutcome(completed, hasRealSubagentOutput(completed));

	const limitNote = formatReportPhaseFailureNote(completed);

	if (completed.errorMessage) return formatProviderFailure(completed) + limitNote;

	if (completed.status === "completed" && endedInReportPhase) {
		return formatReportPhaseOutcome({ ...completed, endedInReportPhase });
	}

	const facts = headerFacts(completed);

	return (verdict === "completed" ? completedHeader(facts) : endedHeader(facts, verdict)) + summary + limitNote;
}

function completedRunDetails(completed: CompletedSubagentResult) {
	const details: CompletedRunDetails = {
		id: completed.id,
		name: completed.name,
		agent: completed.agent,
		mode: completed.mode,
		status: completed.status,
		deliveryState: completed.deliveryState,
		parentClosePolicy: completed.parentClosePolicy,
		async: completed.async,
		exitCode: completed.exitCode,
		elapsed: completed.elapsed,
		outputTokens: completed.outputTokens,
		contextTokens: completed.contextTokens,
		contextWindow: completed.contextWindow,
		sessionFile: completed.sessionFile,
		...getTimeoutResultDetails(completed),
	};

	if (completed.summarySource === "watcher-reaped") details.summarySource = completed.summarySource;

	if (stoppedByOperator(completed)) details.stoppedByOperator = true;

	if (completed.deliveryId) details.deliveryId = completed.deliveryId;

	if (completed.errorMessage) details.errorMessage = completed.errorMessage;

	return details;
}

// WARNING: call it once per delivery: it records that the run's worktree handoff reached the parent.
export function reportCompletedRun(completed: CompletedSubagentResult, verdict: OutcomeVerdict) {
	const worktreeNote = deliverWorktreeNote(completed);
	const fallbackNote = formatBackgroundHostFallbackNote(completed);

	const contextNote = formatFinalContextUsage(completed);

	return {
		text:
			formatOutcome(completed, verdict) +
			operatorStopText(completed.operatorStop, stoppedByOperator(completed) ? "said-in-header" : "as-it-ended") +
			worktreeNote +
			formatSessionRef(completed) +
			contextNote +
			formatUnconfirmedStopWarning(completed) +
			fallbackNote,
		summary: withWorktreeNote(completed.summary, worktreeNote) + fallbackNote,
		details: completedRunDetails(completed),
	} satisfies CompletedRunReport;
}

export type SubagentPingResult = SubagentResult & { ping: NonNullable<SubagentResult["ping"]> };

interface PingNotes {
	worktree: string;
	stopWarning: string;
	fallback: string;
}

function pingReport(running: RunningSubagent, result: SubagentPingResult) {
	const notes: PingNotes = {
		worktree: deliverWorktreeNote(result),
		stopWarning: formatUnconfirmedStopWarning(result),
		fallback: formatBackgroundHostFallbackNote({
			name: running.name,
			backgroundHostFallback: result.backgroundHostFallback,
		}),
	};

	const details = {
		id: running.id,
		agent: running.agent,
		async: isAsyncRun(running),
		elapsed: result.elapsed,
		outputTokens: result.outputTokens,
		sessionFile: result.sessionFile,
		message: withWorktreeNote(result.ping.message, notes.worktree) + notes.fallback,
		...getUnconfirmedStopDetails(result),
	};

	return { notes, details };
}

export function reportSteeredPing(running: RunningSubagent, result: SubagentPingResult) {
	const { ping, elapsed, sessionFile } = result;
	const { notes, details } = pingReport(running, result);

	return {
		text:
			`Sub-agent "${ping.name}" needs help (${formatElapsed(elapsed)}).\n\n${ping.message}` +
			operatorStopText(running.operatorStop, "as-it-ended") +
			notes.worktree +
			(sessionFile ? formatResumableSessionRef(sessionFile) : "") +
			notes.stopWarning +
			formatUnconfirmedResumeCaution(result) +
			notes.fallback,
		details: {
			...details,
			name: ping.name,
			task: running.task,
			mode: running.mode,
			deliveryState: running.deliveryState,
			parentClosePolicy: running.parentClosePolicy,
			blocking: running.blocking,
		},
	};
}

export function reportAwaitedPing(running: RunningSubagent, result: SubagentPingResult) {
	const { ping, elapsed, sessionFile } = result;
	const { notes, details } = pingReport(running, result);

	const resume = sessionFile
		? `Resume it with subagent_resume using sessionFile ${sessionFile}.${formatUnconfirmedResumeCaution(result)}`
		: "It kept no session file, so it cannot be resumed; launch a new subagent.";

	return {
		text:
			`Sub-agent "${running.name}" requested help and exited after ${formatElapsed(elapsed)}. ${resume}` +
			`\n\nMessage from the subagent:\n${ping.message}` +
			operatorStopText(running.operatorStop, "as-it-ended") +
			notes.worktree +
			notes.stopWarning +
			notes.fallback,
		details: { ...details, name: running.name, status: "pinged" as const, deliveryState: "awaited" as const },
	};
}

// WARNING: one wrong field makes the whole details unreadable, and Pi then draws the raw message.
const RUN_DETAILS_SCHEMA = Type.Object({
	name: Type.Optional(Type.String()),
	agent: Type.Optional(Type.String()),
	status: Type.Optional(Type.String()),
	exitCode: Type.Optional(Type.Number()),
	elapsed: Type.Optional(Type.Number()),
	errorMessage: Type.Optional(Type.String()),
	summary: Type.Optional(Type.String()),
	sessionFile: Type.Optional(Type.String()),
	contextTokens: Type.Optional(Type.Number()),
	contextWindow: Type.Optional(Type.Number()),
	stoppedByOperator: Type.Optional(Type.Boolean()),
} satisfies Partial<Record<keyof CompletedRunDetails | "summary", TSchema>>);

export type ReadRunDetails = Static<typeof RUN_DETAILS_SCHEMA>;

export function readRunDetails({ details }: { details?: unknown }) {
	return Value.Check(RUN_DETAILS_SCHEMA, details) ? details : undefined;
}

const PING_DETAILS_SCHEMA = Type.Object({
	name: Type.Optional(Type.String()),
	agent: Type.Optional(Type.String()),
	elapsed: Type.Optional(Type.Number()),
	sessionFile: Type.Optional(Type.String()),
	message: Type.Optional(Type.String()),
} satisfies Partial<Record<keyof ReturnType<typeof reportSteeredPing>["details"], TSchema>>);

export function readPingDetails({ details }: { details?: unknown }) {
	return Value.Check(PING_DETAILS_SCHEMA, details) ? details : undefined;
}

export type StoredResult = Partial<Pick<CustomMessageEntry, "content" | "details">> & {
	type: string;
	customType?: string;
};

export function recoverResultDetails(entry: StoredResult) {
	if (entry.type !== "custom_message" || entry.customType !== SUBAGENT_RESULT_MESSAGE_TYPE) return undefined;
	const details: JsonValue = parseJson(JSON.stringify(entry.details ?? null));

	if (!isJsonObject(details)) return undefined;
	const text = (field: keyof CompletedRunDetails) => readJsonString(details[field]);
	const count = (field: keyof CompletedRunDetails) => readJsonNumber(details[field]);
	const name = text("name");
	const id = text("id") ?? name;

	if (!id || !name) return undefined;
	const status = text("status");
	const exitCode = count("exitCode");

	return {
		id,
		name,
		agent: text("agent"),
		status: isCompletionStatus(status) ? status : exitCode === 0 ? "completed" : "failed",
		exitCode,
		elapsed: count("elapsed"),
		sessionFile: text("sessionFile"),
		errorMessage: text("errorMessage"),
	} satisfies Partial<CompletedRunDetails>;
}

export function bodyAfterHeader(text: string) {
	return text.split("\n\n", 2)[1];
}
