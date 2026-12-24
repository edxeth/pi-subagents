import { visibleWidth } from "@earendil-works/pi-tui";
import { agentTag } from "../agents/agent-tag.ts";
import { cutToCells, fitWithTail } from "../text/cell-fit.ts";
import { shortcutLabel } from "../keybindings/extension-keybindings.ts";
import type { PanelPalette } from "./panel-palette.ts";
import type { RunningSubagent } from "../types.ts";

const TOOL_DISPLAY = new Map([
	["read", "reading"],
	["bash", "running command"],
	["edit", "editing"],
	["write", "writing"],
	["grep", "searching"],
	["find", "finding files"],
	["ls", "listing"],
]);

export function getTerminalColumns() {
	return process.stdout.columns ?? 80;
}

export function formatCompactCount(count: number) {
	if (count >= 1_000_000) {
		return `${(count / 1_000_000).toFixed(1).replace(/\.0$/, "")}M`;
	}

	if (count >= 1_000) {
		return `${(count / 1_000).toFixed(1).replace(/\.0$/, "")}K`;
	}

	return `${count}`;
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
	const groups = new Map<string, number>();

	for (const toolName of toolNames) {
		const action = TOOL_DISPLAY.get(toolName) ?? toolName;
		groups.set(action, (groups.get(action) ?? 0) + 1);
	}

	return [...groups.entries()]
		.map(([action, count]) => {
			if (count <= 1) return `${action}…`;
			const noun = action === "searching" ? "patterns" : "files";

			return `${action} ${count} ${noun}…`;
		})
		.join(", ");
}

export function describeActivity(toolNames: string[], responseText?: string) {
	if (toolNames.length > 0) return activitySummary(toolNames);

	const preview = responseText ? firstNonEmptyLine(responseText, 80) : "";

	return preview || "thinking…";
}

export function renderAgentBadge(palette: PanelPalette, agent: RunningSubagent) {
	return palette.agentType(agentTag(agent.agent ?? "subagent"), agent.deliveryState !== "detached");
}

export function ordinaryStatsParts(agent: RunningSubagent) {
	const stats: string[] = [];

	const toolUses = agent.toolUses ?? 0;

	if (toolUses > 0) {
		stats.push(`${toolUses} tool use${toolUses === 1 ? "" : "s"}`);
	}

	if (agent.contextLabel) {
		stats.push(agent.contextLabel);
	} else {
		const snapshot = agent.contextTokens ?? 0;

		if (snapshot > 0) stats.push(`${formatCompactCount(snapshot)} tokens`);
	}

	return stats;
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

const SEPARATOR = " · ";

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
