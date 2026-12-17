import { agentTag } from "../agents/agent-tag.ts";
import { shortcutLabel } from "./extension-keybindings.ts";
import type { RunningSubagent, WidgetThemeLike } from "../types.ts";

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

export function renderAgentBadge(theme: WidgetThemeLike, agent: RunningSubagent) {
	const label = agent.agent ?? "subagent";

	if (agent.deliveryState === "detached") {
		return theme.fg("muted", agentTag(label));
	}

	return theme.fg("accent", agentTag(label));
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

export function overflowHint(theme: WidgetThemeLike, hiddenCount: number, candidatesTruncated: boolean) {
	if (hiddenCount > 0) {
		const noun = hiddenCount === 1 ? "subagent" : "subagents";

		return theme.fg("muted", `... (+${hiddenCount} more ${noun} — ${showAllWith()} to show all)`);
	}

	if (candidatesTruncated) return theme.fg("muted", `... — ${showAllWith()} to show all`);

	return undefined;
}
