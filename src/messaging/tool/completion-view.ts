import type { AgentToolResult } from "@earendil-works/pi-coding-agent";
import type { Component } from "@earendil-works/pi-tui";
import { Type } from "typebox";
import { Value } from "typebox/value";
import { formatFinalContextUsage, stripReportFooters } from "../../child-run/final-context-usage.ts";
import {
	isCompletionStatus,
	type ReadRunDetails,
	readRunDetails,
	stripRunHeader,
} from "../../child-run/outcome-report.ts";
import { formatElapsed } from "../../text/elapsed-format.ts";
import { expandableLines, type RenderOptions, reuseText, subagentHeader, type ThemeLike } from "./message-box.ts";

const PREVIEW_LINES = 10;

const BATCH_DETAILS_SCHEMA = Type.Object({ children: Type.Array(Type.Unknown()) });

const RESULT_KIND_SCHEMA = Type.Object({
	status: Type.Optional(Type.String()),
	children: Type.Optional(Type.Array(Type.Unknown())),
});

interface BatchChildArgs {
	name?: string;
	agent?: string;
	task?: string;
	title?: string;
}

interface SubagentBatchArgs {
	children?: BatchChildArgs[];
}

interface ToolResultKind {
	status: string | undefined;
	isBatch: boolean;
	isFinal: boolean;
}

export function getToolResultKind(result: AgentToolResult<unknown>) {
	if (!Value.Check(RESULT_KIND_SCHEMA, result.details))
		return { status: undefined, isBatch: false, isFinal: false } satisfies ToolResultKind;
	const { status, children } = result.details;

	return { status, isBatch: children !== undefined, isFinal: isCompletionStatus(status) } satisfies ToolResultKind;
}

export function completionFailed(details: ReadRunDetails) {
	return !!details.errorMessage || (details.exitCode ?? 0) !== 0;
}

export function elapsedText(elapsed: number | undefined) {
	return elapsed === undefined ? "?" : formatElapsed(elapsed);
}

export function sessionResumeFooter(options: RenderOptions, sessionFile: string | undefined, theme: ThemeLike) {
	if (!options.expanded || !sessionFile) return [];

	return ["", theme.fg("dim", `Session: ${sessionFile}`), theme.fg("dim", `Resume:  pi --session ${sessionFile}`)];
}

function contextUsageLines({ contextTokens, contextWindow }: ReadRunDetails, theme: ThemeLike) {
	const usage = formatFinalContextUsage({ contextTokens, contextWindow }).trim();

	return usage ? [theme.fg("dim", usage)] : [];
}

function completionSummary(text: string, details: ReadRunDetails) {
	if (details.summary !== undefined) return details.summary;

	return stripRunHeader(stripReportFooters(text), {
		name: details.name ?? "subagent",
		elapsed: elapsedText(details.elapsed),
		exitCode: details.exitCode ?? 0,
	});
}

function completionStatus({ status, errorMessage, exitCode = 0, stoppedByOperator }: ReadRunDetails) {
	if (stoppedByOperator) return "stopped by you";

	if (status === "cancelled") return "cancelled";

	if (errorMessage) return "failed (provider/agent error)";

	return exitCode === 0 ? "completed" : `failed (exit ${exitCode})`;
}

function detailLines(
	details: ReadRunDetails,
	summary: string,
	options: RenderOptions,
	theme: ThemeLike,
	asked?: BatchChildArgs,
) {
	const name = details.name ?? asked?.name ?? "subagent";
	const icon = completionFailed(details) ? theme.fg("error", "✗") : theme.fg("success", "✓");
	const outcome = `${completionStatus(details)} ${theme.fg("dim", `(${elapsedText(details.elapsed)})`)}`;

	return [
		subagentHeader(theme, icon, name, details.agent ?? asked?.agent, outcome),
		...expandableLines(summary, options, theme, PREVIEW_LINES),
		...contextUsageLines(details, theme),
		...sessionResumeFooter(options, details.sessionFile, theme),
	];
}

export function completionLines(text: string, details: ReadRunDetails, options: RenderOptions, theme: ThemeLike) {
	return detailLines(details, completionSummary(text, details), options, theme);
}

export function formatSubagentCompletionLines(
	result: AgentToolResult<unknown>,
	options: RenderOptions,
	theme: ThemeLike,
) {
	const first = result.content?.[0];

	return completionLines(first?.type === "text" ? first.text : "", readRunDetails(result) ?? {}, options, theme);
}

export function formatSubagentBatchLines(
	result: AgentToolResult<unknown>,
	args: SubagentBatchArgs | undefined,
	options: RenderOptions,
	theme: ThemeLike,
) {
	const children = Value.Check(BATCH_DETAILS_SCHEMA, result.details) ? result.details.children : [];

	const lines: string[] = [];

	for (const [index, rawChild] of children.entries()) {
		const child = readRunDetails({ details: rawChild }) ?? {};
		const asked = Array.isArray(args?.children) ? args.children[index] : undefined;

		if (index > 0) lines.push("");
		lines.push(...detailLines(child, child.summary ?? "", options, theme, asked));
	}

	return lines;
}

export function renderSubagentCompletionText(
	result: AgentToolResult<unknown>,
	context: RenderOptions & { lastComponent?: Component | undefined },
	theme: ThemeLike,
) {
	const text = reuseText(context.lastComponent);
	text.setText(`\n${formatSubagentCompletionLines(result, context, theme).join("\n")}`);

	return text;
}

export function formatTaskPreview(task: string | undefined, options: RenderOptions, theme: ThemeLike) {
	if (!task) return "";

	return `\n${expandableLines(task, options, theme, PREVIEW_LINES, "toolOutput").join("\n")}`;
}
