import { existsSync, readFileSync, statSync } from "node:fs";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { truncateToWidth } from "@earendil-works/pi-tui";
import { getSubagentActivityStartIndex } from "../session/session-files.ts";
import {
	describeActivity,
	firstNonEmptyLine,
	formatCompactCount,
	formatElapsedMs,
	getTerminalColumns,
	renderAgentBadge,
} from "./widget-format.ts";
import {
	contextTokensOf,
	lastAssistantTextOf,
	parseSessionEntries,
	pendingToolCalls,
	summarizeMessages,
	terminalActivity,
} from "./widget-session-stats.ts";
import { readVerifiedRunDisplay, type VerifiedCandidateDisplay } from "../vf/widget.ts";
import type { RunningSubagent, SessionUsage, WidgetThemeLike, WidgetTuiLike } from "../types.ts";

/** Lines for one verified fan-out group, and whether its attempt rows were cut to fit the budget. */
interface VerifiedGroupRender {
	lines: string[];
	truncated: boolean;
}

/** One candidate row inside a verified group. */
interface AttemptRow {
	label: string;
	detail: string[];
	dim: boolean;
}

const SPINNER = ["◜", "◠", "◝", "◞", "◡", "◟"];

const MAX_WIDGET_LINES = 10;

const LINES_PER_AGENT = 3;

/** Group phase label; a provisioning fan-out is announced as "starting". */
function verifiedPhase(display: { state: string }): string {
	return display.state === "provisioning" ? "starting" : display.state === "verifying" ? "verifying" : display.state;
}

/** Settled candidates show their exit; running ones show the live activity. */
function candidateState(candidate: VerifiedCandidateDisplay, stats: RunningSubagent): string {
	return candidate.settled
		? candidate.exitCode === null || candidate.exitCode === 0
			? "done"
			: `exit ${candidate.exitCode}`
		: (stats.activity ?? "starting…");
}

/** One attempt row under its group's child connector; the last row closes the tree. */
function attemptRowLine(theme: WidgetThemeLike, childConnector: string, row: AttemptRow, isLastRow: boolean): string {
	const rowConnector = isLastRow ? "└─" : "├─";
	const tone = row.dim ? "muted" : "dim";

	return (
		theme.fg("dim", childConnector) +
		theme.fg("dim", `  ${rowConnector}`) +
		` ${theme.fg(tone, row.label)} ${theme.fg("dim", `· ${row.detail.join(" · ")}`)}`
	);
}

/** Tree rails for the agent at `index` of `count`: the row prefix and its child-rail prefix. */
function agentConnectors(index: number, count: number) {
	const isLast = index === count - 1;

	return { connector: isLast ? "└─" : "├─", childConnector: isLast ? "   " : "│  " };
}

/** Stats segments after the badge: tool uses, then context (label or snapshot). */
function ordinaryStatsParts(agent: RunningSubagent): string[] {
	const stats: string[] = [];

	const toolUses = agent.toolUses ?? 0;

	if (toolUses > 0) {
		stats.push(`${toolUses} tool use${toolUses === 1 ? "" : "s"}`);
	}

	if (agent.contextLabel) {
		stats.push(agent.contextLabel);
	} else {
		// No resolvable context window: show the last-message snapshot, not
		// the cumulative totalTokens sum (which balloons past any window).
		const snapshot = agent.contextTokens ?? 0;

		if (snapshot > 0) stats.push(`${formatCompactCount(snapshot)} tokens`);
	}

	return stats;
}

/**
 * One hint for the whole widget: hidden agents, or truncated candidate rows —
 * never both.
 */
function overflowHint(theme: WidgetThemeLike, hiddenCount: number, candidatesTruncated: boolean): string | undefined {
	if (hiddenCount > 0) {
		const noun = hiddenCount === 1 ? "subagent" : "subagents";

		return theme.fg("muted", `... (+${hiddenCount} more ${noun} — Alt+S to show all)`);
	}

	if (candidatesTruncated) return theme.fg("muted", "... — Alt+S to show all");

	return undefined;
}

export class SubagentWidgetManager {
	private latestCtx: ExtensionContext | null = null;
	private widgetInterval: ReturnType<typeof setInterval> | null = null;
	private widgetFrame = 0;
	private readonly getAgents: () => Iterable<RunningSubagent>;
	/** Per-candidate stat holders for verified runs, keyed by run dir then index. */
	private readonly verifiedCandidateStats = new Map<string, Map<number, RunningSubagent>>();

	constructor(getAgents: () => Iterable<RunningSubagent>) {
		this.getAgents = getAgents;
	}

	reset(): void {
		if (this.widgetInterval) {
			clearInterval(this.widgetInterval);
			this.widgetInterval = null;
		}

		this.widgetFrame = 0;
	}

	attachContext(ctx: ExtensionContext): void {
		this.latestCtx = ctx;
		this.update();
	}

	/**
	 * The session ended while its children run on (a parent `/reload`): stop
	 * drawing into its UI, whose context throws on use once Pi replaced it.
	 * The next session's `attachContext` draws again.
	 */
	detachContext(): void {
		this.reset();
		this.latestCtx = null;
	}

	resolveModelContextWindow(modelRef: string | undefined): number | undefined {
		if (!modelRef || !this.latestCtx?.modelRegistry?.find) return undefined;
		let provider: string | undefined;
		let modelId = modelRef;

		if (modelRef.includes("/")) {
			const [parsedProvider, ...rest] = modelRef.split("/");
			provider = parsedProvider;
			modelId = rest.join("/");
		}

		if (!provider) return undefined;
		const resolvedProvider = provider;
		const candidates = [modelId, modelId.replace(/:[^:]+$/, "")].filter(Boolean);

		const model = [...new Set(candidates)]
			.map((candidate) => this.latestCtx?.modelRegistry.find(resolvedProvider, candidate))
			.find(Boolean);

		return model?.contextWindow;
	}

	renderForTest(width = 120): string[] {
		return this.renderSubagentWidget(
			{ terminal: { columns: width } },
			{
				fg: (_tone: string, text: string) => text,
				bold: (text: string) => text,
			},
		);
	}

	/** Test seam: refresh one agent's session-derived stats without a bound UI context. */
	refreshRunningSubagentStateForTest(agent: RunningSubagent): void {
		this.refreshRunningSubagentState(agent);
	}

	update(): void {
		if (!this.latestCtx?.hasUI) return;

		for (const agent of this.getAgents()) {
			this.refreshRunningSubagentState(agent);
		}

		this.pruneVerifiedCandidateStats();

		this.renderWidgetNow();

		if (![...this.getAgents()].length && this.widgetInterval) {
			clearInterval(this.widgetInterval);
			this.widgetInterval = null;
		}
	}

	/** Drop candidate stat holders whose run is no longer registered in this session. */
	private pruneVerifiedCandidateStats(): void {
		const live = new Set<string>();

		for (const agent of this.getAgents()) {
			if (agent.verifiedRunDir) live.add(agent.verifiedRunDir);
		}

		for (const runDir of this.verifiedCandidateStats.keys()) {
			if (!live.has(runDir)) this.verifiedCandidateStats.delete(runDir);
		}
	}

	/** Reuse the ordinary session parser for one candidate's session file. */
	private candidateStats(agent: RunningSubagent, runDir: string, candidate: VerifiedCandidateDisplay): RunningSubagent {
		let byIndex = this.verifiedCandidateStats.get(runDir);

		if (!byIndex) {
			byIndex = new Map();
			this.verifiedCandidateStats.set(runDir, byIndex);
		}

		let stats = byIndex.get(candidate.index);

		if (!stats) {
			stats = {
				id: `${agent.id}-w${candidate.index}`,
				name: agent.name,
				agent: agent.agent,
				task: agent.task,
				title: agent.title,
				mode: "background",
				executionState: "running",
				deliveryState: "detached",
				parentClosePolicy: "continue",
				blocking: false,
				async: true,
				startTime: agent.startTime,
				sessionFile: candidate.sessionFile,
				modelContextWindow: agent.modelContextWindow,
			};
			byIndex.set(candidate.index, stats);
		}

		this.refreshRunningSubagentState(stats);

		return stats;
	}

	startRefresh(): void {
		this.update();

		if (this.widgetInterval) return;
		this.widgetInterval = setInterval(() => {
			this.widgetFrame++;
			this.update();
		}, 80);
	}

	private resolveContextLabel(
		provider: string | undefined,
		modelId: string | undefined,
		usage: SessionUsage | undefined,
		fallbackContextWindow?: number,
	): string | undefined {
		if (!modelId || !usage) {
			return undefined;
		}

		let resolvedProvider = provider;
		let resolvedModelId = modelId;

		if (!resolvedProvider && resolvedModelId.includes("/")) {
			const [parsedProvider, ...rest] = resolvedModelId.split("/");
			resolvedProvider = parsedProvider;
			resolvedModelId = rest.join("/");
		} else if (resolvedProvider && resolvedModelId.startsWith(`${resolvedProvider}/`)) {
			resolvedModelId = resolvedModelId.slice(resolvedProvider.length + 1);
		}

		if (!resolvedProvider && !fallbackContextWindow) return undefined;

		let contextWindow = fallbackContextWindow ?? 0;

		if (!contextWindow && this.latestCtx?.modelRegistry?.find && resolvedProvider) {
			const candidates = [resolvedModelId, resolvedModelId.replace(/:[^:]+$/, "")].filter(Boolean);

			const model = [...new Set(candidates)]
				.map((candidate) => this.latestCtx?.modelRegistry.find(resolvedProvider, candidate))
				.find(Boolean);

			contextWindow = model?.contextWindow ?? 0;
		}

		if (!contextWindow) return undefined;

		const contextTokens =
			usage.totalTokens ?? (usage.input ?? 0) + (usage.output ?? 0) + (usage.cacheRead ?? 0) + (usage.cacheWrite ?? 0);

		if (!contextTokens) return undefined;

		const pct = Math.min((contextTokens / contextWindow) * 100, 100);

		return `${formatCompactCount(contextTokens)}/${formatCompactCount(contextWindow)} ctx (${pct.toFixed(1)}%)`;
	}

	private refreshRunningSubagentState(agent: RunningSubagent): void {
		agent.taskPreview = firstNonEmptyLine(agent.title ?? agent.task, 46);

		try {
			if (!existsSync(agent.sessionFile)) return;

			const stat = statSync(agent.sessionFile);

			if (agent.lastSessionSize === stat.size && agent.messageCount != null) {
				return;
			}

			agent.lastSessionSize = stat.size;

			this.applySessionStats(agent);
		} catch {
			agent.activity ??= "starting…";
		}
	}

	/** Re-read the session transcript and overwrite the agent's derived stats. */
	private applySessionStats(agent: RunningSubagent): void {
		const lines = readFileSync(agent.sessionFile, "utf8")
			.split("\n")
			.filter((line: string) => line.trim());

		const entries = parseSessionEntries(lines);
		const activityStartIndex = getSubagentActivityStartIndex(entries);
		const summary = summarizeMessages(entries, activityStartIndex);

		const pendingTools = pendingToolCalls(
			entries,
			summary.lastAssistant,
			summary.lastAssistantIndex,
			activityStartIndex,
		);

		const contextSource = summary.lastAssistantWithUsage ?? summary.lastAssistant;

		agent.messageCount = summary.messageCount;
		agent.toolUses = summary.toolUses;
		agent.totalTokens = summary.totalTokens;
		agent.contextTokens = contextTokensOf(contextSource);
		agent.contextLabel = this.resolveContextLabel(
			contextSource?.provider,
			contextSource?.model,
			contextSource?.usage,
			agent.modelContextWindow,
		);
		agent.lastAssistantText = lastAssistantTextOf(summary.lastAssistant);
		agent.pendingToolCount = pendingTools.size;
		agent.activity =
			terminalActivity(summary.lastAssistant) ?? describeActivity([...pendingTools.values()], agent.lastAssistantText);
	}

	private renderSubagentWidget(tui: WidgetTuiLike, theme: WidgetThemeLike): string[] {
		const agents = [...this.getAgents()];

		// If no running subagents, show nothing
		if (agents.length === 0) return [];

		const width = tui?.terminal?.columns ?? getTerminalColumns();

		return this.renderAgentRows(agents, theme).map((line) => truncateToWidth(line, Math.max(1, width - 4)));
	}

	/** Header plus one block of rows per visible agent, under the shared line budget. */
	private renderAgentRows(agents: RunningSubagent[], theme: WidgetThemeLike): string[] {
		const lines: string[] = [];
		const maxVisibleAgents = Math.floor((MAX_WIDGET_LINES - 2) / LINES_PER_AGENT);
		const visibleAgents = agents.length > maxVisibleAgents ? agents.slice(0, maxVisibleAgents) : agents;
		const hiddenCount = agents.length - visibleAgents.length;

		// Verified groups render one row per candidate, so their lines must be
		// accounted against the same cap as ordinary agents. Ordinary agents
		// take a fixed LINES_PER_AGENT each; the verified groups share what is
		// left, so several concurrent runs cannot overflow the widget.
		const displays = visibleAgents.map((agent) =>
			agent.verifiedRunDir ? readVerifiedRunDisplay(agent.verifiedRunDir) : null,
		);

		const ordinaryLines = displays.filter((display) => display === null).length * LINES_PER_AGENT;

		const verifiedGroupBudget = Math.max(visibleAgents.length * 2, MAX_WIDGET_LINES - 1 - 1 - ordinaryLines);

		let verifiedGroupsLeft = displays.filter((display) => display !== null).length;
		let verifiedBudgetUsed = 0;
		let candidatesTruncated = false;

		const spinner = SPINNER[this.widgetFrame % SPINNER.length] ?? "●";
		const oldestStartTime = Math.min(...agents.map((agent) => agent.startTime));
		lines.push(
			theme.fg("accent", "●") +
				" " +
				theme.fg("accent", "Agents") +
				theme.fg("dim", ` · ${agents.length} running · ${formatElapsedMs(oldestStartTime)}`),
		);

		for (const [i, agent] of visibleAgents.entries()) {
			const { connector, childConnector } = agentConnectors(i, visibleAgents.length);
			const display = displays[i];

			if (display && agent.verifiedRunDir) {
				const groupBudget = Math.max(2, Math.floor((verifiedGroupBudget - verifiedBudgetUsed) / verifiedGroupsLeft));

				verifiedGroupsLeft--;

				const group = this.renderVerifiedGroup(
					theme,
					spinner,
					agent,
					agent.verifiedRunDir,
					display,
					connector,
					childConnector,
					groupBudget,
				);

				candidatesTruncated ||= group.truncated;
				verifiedBudgetUsed += group.lines.length;
				lines.push(...group.lines);
				continue;
			}

			lines.push(...this.ordinaryAgentLines(agent, theme, connector, childConnector, spinner));
		}

		const hint = overflowHint(theme, hiddenCount, candidatesTruncated);

		if (hint) lines.push(hint);

		return lines;
	}

	/** Header, title and activity rows for one ordinary (non-verified) agent. */
	private ordinaryAgentLines(
		agent: RunningSubagent,
		theme: WidgetThemeLike,
		connector: string,
		childConnector: string,
		spinner: string,
	): string[] {
		const stats = ordinaryStatsParts(agent);

		const header =
			theme.fg("dim", connector) +
			` ${theme.fg("accent", spinner)} ${theme.bold(agent.name)} ${renderAgentBadge(theme, agent)}` +
			(stats.length > 0 ? ` ${theme.fg("dim", "·")} ${theme.fg("dim", stats.join(" · "))}` : "");

		const lines = [header];

		const displayTitle = agent.taskPreview ?? firstNonEmptyLine(agent.title ?? agent.task, 46);

		if (displayTitle) {
			const modelSuffix = agent.modelRef ? theme.fg("dim", ` · ${agent.modelRef}`) : "";
			lines.push(theme.fg("dim", childConnector) + theme.fg("muted", `  ${displayTitle}`) + modelSuffix);
		}

		const activity = agent.activity ?? "starting…";
		lines.push(theme.fg("dim", childConnector) + theme.fg("dim", `  ${activity}`));

		return lines;
	}

	/**
	 * One row per candidate under a single logical child. The group keeps the
	 * widget budget: its rows share the lines the other visible agents leave,
	 * and overflow folds into the same Alt+S hint the agent list uses.
	 */
	private renderVerifiedGroup(
		theme: WidgetThemeLike,
		spinner: string,
		agent: RunningSubagent,
		runDir: string,
		display: NonNullable<ReturnType<typeof readVerifiedRunDisplay>>,
		connector: string,
		childConnector: string,
		linesLeft: number,
	): VerifiedGroupRender {
		const header =
			theme.fg("dim", connector) +
			` ${theme.fg("accent", spinner)} ${theme.bold(agent.name)} ${renderAgentBadge(theme, agent)}` +
			` ${theme.fg("dim", "·")} ${theme.fg("dim", `${display.candidateCount} attempts · ${verifiedPhase(display)}`)}`;

		const lines = [header];

		// The group shares the widget budget with the other visible agents.
		const baseRows = Math.max(1, linesLeft - 1);
		const rows = this.candidateRows(agent, runDir, display);

		if (display.state === "verifying") {
			rows.push({ label: "verifier", detail: [`ranking ${display.candidateCount} traces…`], dim: false });
		}

		const visibleRows = rows.slice(0, rows.length > baseRows ? baseRows - 1 : baseRows);

		for (const [i, row] of visibleRows.entries()) {
			lines.push(
				attemptRowLine(theme, childConnector, row, i === visibleRows.length - 1 && visibleRows.length === rows.length),
			);
		}

		const hiddenRows = rows.length - visibleRows.length;

		if (hiddenRows > 0) {
			const noun = hiddenRows === 1 ? "attempt" : "attempts";
			lines.push(theme.fg("muted", `${childConnector}  ... (+${hiddenRows} more ${noun})`));
		}

		return { lines, truncated: hiddenRows > 0 };
	}

	/** Live rows for the group's candidates, in manifest order. */
	private candidateRows(
		agent: RunningSubagent,
		runDir: string,
		display: NonNullable<ReturnType<typeof readVerifiedRunDisplay>>,
	): AttemptRow[] {
		const rows: AttemptRow[] = [];

		for (const candidate of display.candidates) {
			const stats = this.candidateStats(agent, runDir, candidate);
			const detail: string[] = [candidateState(candidate, stats)];

			const toolUses = stats.toolUses ?? 0;

			if (toolUses > 0) detail.push(`${toolUses} tool use${toolUses === 1 ? "" : "s"}`);

			if (stats.contextLabel) detail.push(stats.contextLabel);
			rows.push({
				label: `attempt ${candidate.index}`,
				detail,
				dim: candidate.settled,
			});
		}

		return rows;
	}

	private renderWidgetNow(): void {
		if (!this.latestCtx?.hasUI) return;
		// SAFETY: The SDK theme's `fg` accepts its ThemeColor names; this widget
		// only passes the literals "accent", "dim" and "muted", all ThemeColor members.
		const theme = this.latestCtx.ui.theme as WidgetThemeLike;
		const lines = this.renderSubagentWidget({ terminal: { columns: getTerminalColumns() } }, theme);
		this.latestCtx.ui.setWidget("subagent-status", lines.length ? lines : undefined, { placement: "aboveEditor" });
	}
}
