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

export function formatElapsedMs(startTime: number) {
	return `${((Date.now() - startTime) / 1000).toFixed(1)}s`;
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
		return theme.fg("muted", `[${label}]`);
	}

	return theme.fg("accent", `[${label}]`);
}
