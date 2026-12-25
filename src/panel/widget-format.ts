import { visibleWidth } from "@earendil-works/pi-tui";
import { agentTag } from "../agents/agent-tag.ts";
import { cutToCells, fitWithTail } from "../text/cell-fit.ts";
import { shortcutLabel } from "../keybindings/extension-keybindings.ts";
import { formatCompactCount } from "../text/count-format.ts";
import { type PanelPalette, SEPARATOR, WORKING_MARK } from "./panel-palette.ts";
import type { RunningSubagent } from "../types.ts";

const TOOL_DISPLAY = new Map([
	["read", { action: "reading", objects: "files" }],
	["bash", { action: "running command", objects: "files" }],
	["edit", { action: "editing", objects: "files" }],
	["write", { action: "writing", objects: "files" }],
	["grep", { action: "searching", objects: "patterns" }],
	["find", { action: "finding files", objects: "files" }],
	["ls", { action: "listing", objects: "files" }],
]);

export function getTerminalColumns() {
	return process.stdout.columns ?? 80;
}

export function firstNonEmptyLine(text: string, maxLen = 60) {
	const line =
		text
			.split("\n")
			.map((value) => value.trim())
			.find(Boolean) ?? "";

	return line.length > maxLen ? `${line.slice(0, maxLen)}…` : line;
}

function activitySummary(toolNames: string[]) {
	const counts = new Map<string, number>();

	for (const toolName of toolNames) counts.set(toolName, (counts.get(toolName) ?? 0) + 1);

	return [...counts]
		.map(([toolName, count]) => {
			const { action, objects } = TOOL_DISPLAY.get(toolName) ?? { action: toolName, objects: "files" };

			return count === 1 ? `${action}…` : `${action} ${count} ${objects}…`;
		})
		.join(", ");
}

export function describeActivity(toolNames: string[], responseText?: string) {
	if (toolNames.length > 0) return activitySummary(toolNames);

	const preview = responseText ? firstNonEmptyLine(responseText, 80) : "";

	return preview || "thinking…";
}

export function taskPreviewOf(agent: Pick<RunningSubagent, "title" | "task">) {
	return firstNonEmptyLine(agent.title ?? agent.task, 46);
}

// WARNING: DESIGN.md (Working rows, Verified runs): the first row of an agent and of a verified run.
export function agentHeader(
	palette: PanelPalette,
	connector: string,
	agent: RunningSubagent,
	facts: readonly string[],
) {
	const type = palette.agentType(agentTag(agent.agent ?? "subagent"), agent.deliveryState !== "detached");
	const lead = `${palette.secondary(connector)} ${palette.accent(WORKING_MARK, true)} ${palette.text(agent.name, true)} ${type}`;

	return facts.length === 0 ? lead : `${lead} ${palette.secondary(`· ${facts.join(SEPARATOR)}`)}`;
}

export function toolUseFacts({ toolUses = 0 }: Pick<RunningSubagent, "toolUses">) {
	return toolUses > 0 ? [`${toolUses} tool use${toolUses === 1 ? "" : "s"}`] : [];
}

export function ordinaryStatsParts(agent: RunningSubagent) {
	const { contextLabel, contextTokens = 0 } = agent;
	const context = contextLabel || (contextTokens > 0 ? `${formatCompactCount(contextTokens)} tokens` : "");

	return [...toolUseFacts(agent), ...(context ? [context] : [])];
}

// WARNING: README (keybindings): names the first configured key, or the command when the key is turned off.
function showAllWith() {
	return shortcutLabel("agents.list.toggle") ?? "/subagents";
}

export function overflowHint(palette: PanelPalette, hiddenCount: number, candidatesTruncated: boolean) {
	if (hiddenCount > 0) {
		const noun = hiddenCount === 1 ? "subagent" : "subagents";

		return palette.secondary(`... (+${hiddenCount} more ${noun} — ${showAllWith()} to show all)`);
	}

	if (candidatesTruncated) return palette.secondary(`... — ${showAllWith()} to show all`);

	return undefined;
}

export interface AttemptRow {
	label: string;
	detail: string[];
	elapsed?: string;
	dim: boolean;
}

// WARNING: DESIGN.md (Working rows): the current step in the bold accent, then a secondary separator and its time in main text; the time stays whole as fitWithTail keeps it, and a width too small for the time cuts the time in secondary.
export function stepLine(palette: PanelPalette, step: string, elapsed: string | undefined, room: number) {
	const tail = elapsed === undefined ? "" : `${SEPARATOR}${elapsed}`;
	const time = elapsed === undefined ? "" : palette.secondary(SEPARATOR) + palette.text(elapsed);
	const stepRoom = room - visibleWidth(tail);

	if (stepRoom < 1) {
		const cut = cutToCells(tail, room);

		return cut === tail ? time : palette.secondary(cut);
	}

	const shown = cutToCells(step, stepRoom);

	return (shown === "" ? "" : palette.accent(shown, true)) + time;
}

// WARNING: DESIGN.md (Verified runs): a running attempt or the verifier colors its step as stepLine does and keeps its facts secondary; a settled attempt is secondary throughout. Facts show only when they fit beside the step time.
export function attemptRowLine(
	palette: PanelPalette,
	lineWidth: number,
	childConnector: string,
	row: AttemptRow,
	isLastRow: boolean,
) {
	const rowConnector = isLastRow ? "└─" : "├─";
	const leadText = `${childConnector}  ${rowConnector} ${row.label} `;
	const [state = "", ...facts] = row.detail;
	const room = lineWidth - visibleWidth(`${leadText}· `);
	const stepTail = row.elapsed === undefined ? "" : `${SEPARATOR}${row.elapsed}`;
	const factsText = facts.map((fact) => `${SEPARATOR}${fact}`).join("");
	const withFacts = visibleWidth(`${stepTail}${factsText}`) < room;

	if (row.dim)
		return palette.secondary(`${leadText}· ${fitWithTail(state, withFacts ? stepTail + factsText : stepTail, room)}`);
	const lead = `${palette.secondary(`${childConnector}  ${rowConnector}`)} ${palette.text(row.label)} ${palette.secondary("· ")}`;

	if (!withFacts) return lead + stepLine(palette, state, row.elapsed, room);

	return lead + stepLine(palette, state, row.elapsed, room - visibleWidth(factsText)) + palette.secondary(factsText);
}
