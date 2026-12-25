import { existsSync } from "node:fs";
import { Type } from "typebox";
import { Value } from "typebox/value";
import type { PollResult } from "../mux/poll.ts";
import {
	findLatestAssistantContextSnapshot,
	getNewEntries,
	type AssistantContextSnapshot,
} from "../session/session.ts";
import {
	endedUnderContextPressure,
	SUBAGENT_CONTEXT_PRESSURE_FAILURE_REASON,
	SUBAGENT_CONTEXT_PRESSURE_REASON,
} from "../session/completion-reason.ts";
import { formatWholeCompactCount } from "../text/count-format.ts";
import { traceSubagentLaunch } from "../trace.ts";
import type { RunningSubagent } from "../types.ts";

export interface FinalContextUsage {
	contextTokens?: number;
	contextWindow?: number;
	contextWarned?: boolean;
	contextExhausted?: boolean;
	errorMessage?: string;
}

const SESSION_LEAD = "\n\nSession: ";

const RESUME_LEAD = "\nResume: ";

const USAGE_LEAD = "\n\nSub-agent context: ";

const USAGE_END = " used at finish";

const USAGE_FOOTER = new RegExp(`${USAGE_LEAD}.+${USAGE_END}\\.$`);

const SESSION_FOOTER = new RegExp(`${SESSION_LEAD}.+${RESUME_LEAD}.+$`);

export function stripReportFooters(text: string) {
	return text.replace(USAGE_FOOTER, "").replace(SESSION_FOOTER, "");
}

export function formatResumableSessionRef(sessionFile: string) {
	return `${SESSION_LEAD}${sessionFile}${RESUME_LEAD}subagent_resume with this sessionFile`;
}

export function formatSessionRef(
	result: FinalContextUsage & { sessionFile?: string; timedOut?: string; timeoutBlocksResume?: boolean },
) {
	if (!result.sessionFile) return "";

	if (result.contextWarned) return "";

	if (result.timeoutBlocksResume) return "";

	return `${formatResumableSessionRef(result.sessionFile)}${result.timedOut ? "; the same time limit applies again." : ""}`;
}

const CONTEXT_EXIT_NOTICE =
	"stopped early as instructed by its context-warning policy: " +
	"check what is unfinished and launch a fresh sub-agent for it if needed. " +
	"A short or partial report here is expected and not a failure. " +
	"Do not resume this session; resuming re-does already-summarized work and wastes a turn.";

const FINITE_NUMBER_SCHEMA = Type.Number();

const USED_TOKENS_SCHEMA = Type.Number({ minimum: 0 });

const CONTEXT_WINDOW_SCHEMA = Type.Number({ exclusiveMinimum: 0 });

export function formatFinalContextUsage(result: FinalContextUsage & { reportContextUsage?: boolean }) {
	if (result.reportContextUsage === false) return formatContextExitNotice(result);
	const used = result.contextTokens;
	const maximum = result.contextWindow;

	if (!Value.Check(USED_TOKENS_SCHEMA, used) || !Value.Check(CONTEXT_WINDOW_SCHEMA, maximum)) {
		return formatContextExitNotice(result);
	}

	const percent = Math.floor(Math.min((used / maximum) * 100, 100));

	const usage =
		`${USAGE_LEAD}${formatWholeCompactCount(used)}/` +
		`${formatWholeCompactCount(maximum)} tokens (${percent}%)${USAGE_END}.`;

	if (!result.contextWarned) return usage;

	if (result.errorMessage) return usage;

	return `${usage} It ${CONTEXT_EXIT_NOTICE}`;
}

function formatContextExitNotice(result: FinalContextUsage) {
	if (!result.contextWarned || result.errorMessage) return "";

	return `\n\nSub-agent ${CONTEXT_EXIT_NOTICE}`;
}

function sidecarContextUsage(exitSignal: PollResult | null | undefined) {
	if (
		Value.Check(FINITE_NUMBER_SCHEMA, exitSignal?.contextTokens) &&
		Value.Check(FINITE_NUMBER_SCHEMA, exitSignal?.contextWindow)
	) {
		return { contextTokens: exitSignal.contextTokens, contextWindow: exitSignal.contextWindow } satisfies Pick<
			FinalContextUsage,
			"contextTokens" | "contextWindow"
		> | null;
	}

	return null;
}

function matchesLaunchModel(running: RunningSubagent, snapshot: AssistantContextSnapshot) {
	const snapshotModel = snapshot.provider && snapshot.model ? `${snapshot.provider}/${snapshot.model}` : undefined;

	return running.model !== undefined && running.model === snapshotModel;
}

function sessionContextUsage(running: RunningSubagent) {
	if (running.noSession || !running.modelContextWindow || !existsSync(running.sessionFile)) return null;

	try {
		const snapshot = findLatestAssistantContextSnapshot(
			getNewEntries(running.sessionFile, running.launchEntryCount ?? 0),
		);

		if (!snapshot || !matchesLaunchModel(running, snapshot)) return null;

		return { contextTokens: snapshot.contextTokens, contextWindow: running.modelContextWindow } satisfies Pick<
			FinalContextUsage,
			"contextTokens" | "contextWindow"
		> | null;
	} catch (error) {
		traceSubagentLaunch("context-usage.unreadable", { sessionFile: running.sessionFile, error: String(error) });

		return null;
	}
}

export function resolveFinalContextUsage(running: RunningSubagent, exitSignal: PollResult | null | undefined) {
	const contextWarned =
		exitSignal?.completionReason === SUBAGENT_CONTEXT_PRESSURE_REASON || endedUnderContextPressure(running.sessionFile);

	const warned: { contextWarned?: true } = contextWarned ? { contextWarned: true } : {};

	const exhausted: { contextExhausted?: true } =
		exitSignal?.completionReason === SUBAGENT_CONTEXT_PRESSURE_FAILURE_REASON ? { contextExhausted: true } : {};

	const counts = sidecarContextUsage(exitSignal) ?? sessionContextUsage(running);
	const usage: FinalContextUsage = { ...counts, ...warned, ...exhausted };

	return usage;
}
