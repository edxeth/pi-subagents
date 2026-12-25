import type { AgentToolResult } from "@earendil-works/pi-coding-agent";
import type { Component } from "@earendil-works/pi-tui";
import { type Static, Type } from "typebox";
import { Value } from "typebox/value";
import { formatFinalContextUsage } from "../../child-run/final-context-usage.ts";
import { formatElapsed } from "../../text/elapsed-format.ts";
import { expandableLines, type RenderOptions, reuseText, subagentHeader, type ThemeLike } from "./message-box.ts";

const PREVIEW_LINES = 10;

const COMPLETION_DETAILS_SCHEMA = Type.Object({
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
});

type SubagentCompletionDetails = Static<typeof COMPLETION_DETAILS_SCHEMA>;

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
}

export function getToolResultKind(result: AgentToolResult<unknown>) {
	if (!Value.Check(RESULT_KIND_SCHEMA, result.details))
		return { status: undefined, isBatch: false } satisfies ToolResultKind;

	return { status: result.details.status, isBatch: result.details.children !== undefined } satisfies ToolResultKind;
}

export function readCompletionDetails({ details }: { details?: unknown }) {
	return Value.Check(COMPLETION_DETAILS_SCHEMA, details) ? details : undefined;
}

export function completionFailed(details: SubagentCompletionDetails) {
	return !!details.errorMessage || (details.exitCode ?? 0) !== 0;
}

export function elapsedText(elapsed: number | undefined) {
	return elapsed === undefined ? "?" : formatElapsed(elapsed);
}

export function stripSessionRef(text: string) {
	return text.replace(/\n\nSub-agent context: .+ used at finish\.$/, "").replace(/\n\nSession: .+\nResume: .+$/, "");
}

export function sessionResumeFooter(options: RenderOptions, sessionFile: string | undefined, theme: ThemeLike) {
	if (!options.expanded || !sessionFile) return [];

	return ["", theme.fg("dim", `Session: ${sessionFile}`), theme.fg("dim", `Resume:  pi --session ${sessionFile}`)];
}

function contextUsageLines({ contextTokens, contextWindow }: SubagentCompletionDetails, theme: ThemeLike) {
	const usage = formatFinalContextUsage({ contextTokens, contextWindow }).trim();

	return usage ? [theme.fg("dim", usage)] : [];
}

function completionSummary(text: string, details: SubagentCompletionDetails) {
	if (details.summary !== undefined) return details.summary;
	const name = details.name ?? "subagent";
	const exitCode = details.exitCode ?? 0;
	const elapsed = elapsedText(details.elapsed);

	// WARNING: "failed (exit code N)" is the header in sessions saved by the first releases; no current producer writes it.
	return stripSessionRef(text)
		.replace(`Sub-agent "${name}" completed (${elapsed}).\n\n`, "")
		.replace(`Sub-agent "${name}" failed (exit code ${exitCode}).\n\n`, "")
		.replace(`Sub-agent "${name}" failed after ${elapsed} (exit ${exitCode}).\n\n`, "")
		.replace(`Sub-agent "${name}" failed after ${elapsed} (provider/agent error — auto-retry exhausted).\n\n`, "");
}

function completionStatus({ status, errorMessage, exitCode = 0 }: SubagentCompletionDetails) {
	if (status === "cancelled") return "cancelled";

	if (errorMessage) return "failed (provider/agent error)";

	return exitCode === 0 ? "completed" : `failed (exit ${exitCode})`;
}

function detailLines(
	details: SubagentCompletionDetails,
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

export function completionLines(
	text: string,
	details: SubagentCompletionDetails,
	options: RenderOptions,
	theme: ThemeLike,
) {
	return detailLines(details, completionSummary(text, details), options, theme);
}

export function formatSubagentCompletionLines(
	result: AgentToolResult<unknown>,
	options: RenderOptions,
	theme: ThemeLike,
) {
	const first = result.content?.[0];

	return completionLines(first?.type === "text" ? first.text : "", readCompletionDetails(result) ?? {}, options, theme);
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
		const child = readCompletionDetails({ details: rawChild }) ?? {};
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
