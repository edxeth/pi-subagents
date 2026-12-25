import { recoverResultDetails } from "../child-run/outcome-report.ts";
import { completedSubagentResults, runningSubagents } from "../child-run/state.ts";
import { formatElapsed } from "../text/elapsed-format.ts";
import type { CompletedSubagentResult, SubagentCompletionStatus } from "../types.ts";
import {
	compactStats,
	type CompletedRuntimeArgs,
	completedRuntimeSection,
	readCompletedSessionStats,
	recoverSummary,
} from "./completed-session.ts";
import { launchPolicyReader, type LaunchPolicyReader } from "./launch-policy-sections.ts";
import type { OverlayContext, OverlayItem, ThemeTone } from "./overlay-state.ts";
import { firstLine } from "../text/overlay-rows.ts";

const STATUS_MARKS: Record<SubagentCompletionStatus, { icon: string; color: ThemeTone }> = {
	completed: { icon: "✓", color: "success" },
	cancelled: { icon: "⚡", color: "warning" },
	failed: { icon: "✕", color: "error" },
};

interface CompletedRun extends Omit<CompletedRuntimeArgs, "stats"> {
	id: string;
	name: string;
	agent?: string;
}

function completedItem(run: CompletedRun, activity: string, policyOf: LaunchPolicyReader) {
	const mark = STATUS_MARKS[run.status];
	const stats = readCompletedSessionStats(run.sessionFile);
	const { modelRef, sections } = policyOf(run);

	return {
		id: run.id,
		icon: mark.icon,
		iconColor: mark.color,
		name: run.name,
		agent: run.agent,
		modelRef,
		status: run.status === "completed" ? undefined : run.status,
		stats: [
			...(run.elapsed === undefined ? [] : [formatElapsed(run.elapsed)]),
			...compactStats(stats, run.outputTokens),
		],
		activity,
		detailSections: [...sections, completedRuntimeSection({ ...run, stats })],
		action: { kind: "resume", sessionFile: run.sessionFile },
	} satisfies OverlayItem;
}

function resultSummary(result: CompletedSubagentResult) {
	if (result.errorMessage) return `error: ${firstLine(result.errorMessage, 40)}`;

	return result.summary ? firstLine(result.summary, 40) : `exit ${result.exitCode}`;
}

function recoveredItems(ctx: OverlayContext, listed: ReadonlySet<string>, policyOf: LaunchPolicyReader) {
	const items: OverlayItem[] = [];

	if (!ctx.sessionManager.getSessionFile()) return items;
	const seen = new Set(listed);

	for (const running of runningSubagents.values()) seen.add(running.sessionFile);

	for (const entry of ctx.sessionManager.getEntries()) {
		if (entry.type !== "custom_message") continue;
		const run = recoverResultDetails(entry);

		if (!run?.sessionFile || seen.has(run.sessionFile)) continue;
		seen.add(run.sessionFile);
		const activity = run.errorMessage ? `error: ${firstLine(run.errorMessage, 80)}` : recoverSummary(entry);
		items.push(completedItem(run, activity, policyOf));
	}

	return items;
}

export function buildCompletedItems(ctx: OverlayContext) {
	const policyOf = launchPolicyReader(ctx);
	const latest = new Map<string, CompletedSubagentResult>();

	for (const [id, result] of completedSubagentResults) latest.set(result.sessionFile ?? id, result);

	return [
		...[...latest.values()].map((result) => completedItem(result, resultSummary(result), policyOf)),
		...recoveredItems(ctx, new Set(latest.keys()), policyOf),
	];
}
