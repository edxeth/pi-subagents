import { existsSync } from "node:fs";
import { Type } from "typebox";
import { Value } from "typebox/value";
import type { PollResult } from "../mux/poll.ts";
import {
	findLatestAssistantContextSnapshot,
	getNewEntries,
	type AssistantContextSnapshot,
} from "../session/session.ts";
import { endedUnderContextPressure } from "../session/completion-reason.ts";
import type { RunningSubagent } from "../types.ts";

export interface FinalContextUsage {
	contextTokens?: number;
	contextWindow?: number;
	contextWarned?: boolean;
	contextExhausted?: boolean;
	errorMessage?: string;
}

export function formatSessionRef(
	result: FinalContextUsage & { sessionFile?: string; timedOut?: string; timeoutBlocksResume?: boolean },
) {
	if (!result.sessionFile) return "";

	if (result.contextWarned) return "";

	if (result.timeoutBlocksResume) return "";

	if (result.timedOut) {
		return (
			`\n\nSession: ${result.sessionFile}\n` +
			"To continue this work, use the subagent_resume tool. It applies the same limit again. " +
			"Do not open this file with a plain pi --session command, because that run has no limit."
		);
	}

	return `\n\nSession: ${result.sessionFile}\nResume: pi --session ${result.sessionFile}`;
}

function formatCompactTokens(tokens: number) {
	if (tokens >= 1_000_000) {
		return `${(tokens / 1_000_000).toFixed(1).replace(/\.0$/, "")}M`;
	}

	if (tokens >= 1_000) return `${Math.round(tokens / 1_000)}K`;

	return `${Math.round(tokens)}`;
}

const CONTEXT_EXIT_NOTICE =
	"stopped early as instructed by its context-warning policy: " +
	"check what is unfinished and launch a fresh sub-agent for it if needed. " +
	"A short or partial report here is expected and not a failure. " +
	"Do not resume this session; resuming re-does already-summarized work and wastes a turn.";

const FINITE_NUMBER_SCHEMA = Type.Number();

const USED_TOKENS_SCHEMA = Type.Number({ minimum: 0 });

const CONTEXT_WINDOW_SCHEMA = Type.Number({ exclusiveMinimum: 0 });

export function formatFinalContextUsage(result: FinalContextUsage) {
	const used = result.contextTokens;
	const maximum = result.contextWindow;

	if (!Value.Check(USED_TOKENS_SCHEMA, used) || !Value.Check(CONTEXT_WINDOW_SCHEMA, maximum)) {
		return formatContextExitNotice(result);
	}

	const percent = Math.floor(Math.min((used / maximum) * 100, 100));

	const usage =
		`\n\nSub-agent context: ${formatCompactTokens(used)}/` +
		`${formatCompactTokens(maximum)} tokens (${percent}%) used at finish.`;

	if (!result.contextWarned) return usage;

	if (result.errorMessage) return usage;

	return `${usage} It ${CONTEXT_EXIT_NOTICE}`;
}

export function formatContextExitNotice(result: FinalContextUsage) {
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
	} catch {
		return null;
	}
}

export function resolveFinalContextUsage(running: RunningSubagent, exitSignal: PollResult | null | undefined) {
	const warned: { contextWarned?: true } =
		exitSignal?.completionReason === "context-pressure" ? { contextWarned: true } : wasContextWarned(running);

	const exhausted: { contextExhausted?: true } =
		exitSignal?.completionReason === "context-pressure-failure" ? { contextExhausted: true } : {};

	const counts = sidecarContextUsage(exitSignal) ?? sessionContextUsage(running);
	const usage: FinalContextUsage = { ...counts, ...warned, ...exhausted };

	return usage;
}

function wasContextWarned(running: RunningSubagent) {
	return (endedUnderContextPressure(running.sessionFile) ? { contextWarned: true } : {}) satisfies {
		contextWarned?: true;
	};
}
