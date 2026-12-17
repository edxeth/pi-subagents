import { existsSync } from "node:fs";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";
import { type AppendedLinesCursor, readAppendedLines } from "./appended-lines.ts";
import { type BusySpan, followBusySpan } from "./busy-span.ts";
import { fitWithTail } from "./cell-fit.ts";
import { formatElapsedSince, nextElapsedChangeAt } from "./elapsed-format.ts";
import { rosterChanged } from "./roster-change.ts";
import { type PanelCollapse, panelCollapse, panelHeader } from "./panel-collapse.ts";
import { createWidgetRefresh } from "./widget-refresh.ts";
import { createWidgetSlot, textPanel } from "./widget-slot.ts";
import { WORKING_MARK } from "./working-mark.ts";
import {
	firstNonEmptyLine,
	formatCompactCount,
	getTerminalColumns,
	ordinaryStatsParts,
	overflowHint,
	renderAgentBadge,
} from "./widget-format.ts";
import {
	contextTokensOf,
	createSessionStatsFold,
	foldSessionLine,
	type SessionStatsFold,
	sessionStatsOf,
} from "./widget-session-stats.ts";
import { readVerifiedRunDisplay, type VerifiedCandidateDisplay } from "../vf/widget.ts";
import { verifiedRunFilePaths } from "../vf/run/types.ts";
import type { RunningSubagent, SessionUsage, WidgetThemeLike, WidgetTuiLike } from "../types.ts";

interface AttemptRow {
	label: string;
	detail: string[];
	stepTail?: string;
	dim: boolean;
}

interface WidgetFrame {
	theme: WidgetThemeLike;
	now: number;
	lineWidth: number;
	nextLabelChangeAt: number;
}

interface TranscriptRead {
	cursor: AppendedLinesCursor;
	fold: SessionStatsFold;
	launchEntryCount: number;
}

const MAX_WIDGET_LINES = 10;

const LINES_PER_AGENT = 3;

function verifiedPhase(display: { state: string }) {
	return display.state === "provisioning" ? "starting" : display.state === "verifying" ? "verifying" : display.state;
}

function settledState(candidate: VerifiedCandidateDisplay) {
	return candidate.exitCode === null || candidate.exitCode === 0 ? "done" : `exit ${candidate.exitCode}`;
}

function currentStep(agent: RunningSubagent) {
	return agent.activity === undefined
		? { text: "starting…", startedAt: agent.startTime }
		: { text: agent.activity, startedAt: agent.activityStartedAt };
}

function elapsedLabel(frame: WidgetFrame, from: number) {
	frame.nextLabelChangeAt = Math.min(frame.nextLabelChangeAt, nextElapsedChangeAt(from, frame.now));

	return formatElapsedSince(from, frame.now);
}

function elapsedTail(frame: WidgetFrame, startedAt: number | undefined) {
	return startedAt === undefined ? "" : ` · ${elapsedLabel(frame, startedAt)}`;
}

function sameLines(left: readonly string[] | undefined, right: readonly string[]) {
	return left !== undefined && left.length === right.length && left.every((line, index) => line === right[index]);
}

function attemptRowLine(frame: WidgetFrame, childConnector: string, row: AttemptRow, isLastRow: boolean) {
	const { theme } = frame;
	const rowConnector = isLastRow ? "└─" : "├─";
	const tone = row.dim ? "muted" : "dim";
	const lead = `${theme.fg("dim", childConnector)}${theme.fg("dim", `  ${rowConnector}`)} ${theme.fg(tone, row.label)} `;
	const [state = "", ...facts] = row.detail;
	const room = frame.lineWidth - visibleWidth(`${lead}· `);
	const stepTail = row.stepTail ?? "";
	const withFacts = `${stepTail}${facts.map((fact) => ` · ${fact}`).join("")}`;
	const tail = visibleWidth(withFacts) < room ? withFacts : stepTail;

	return lead + theme.fg("dim", `· ${fitWithTail(state, tail, room)}`);
}

function agentConnectors(index: number, count: number) {
	const isLast = index === count - 1;

	return { connector: isLast ? "└─" : "├─", childConnector: isLast ? "   " : "│  " };
}

export class SubagentWidgetManager {
	private latestCtx: ExtensionContext | null = null;
	private readonly getAgents: () => Iterable<RunningSubagent>;
	private readonly verifiedCandidateStats = new Map<string, Map<number, RunningSubagent>>();
	// WARNING: keep transcript reads here, not on the agent record a /reload keeps, or reloaded code derives nothing until the transcript grows.
	private readonly transcriptReads = new WeakMap<RunningSubagent, TranscriptRead>();
	private readonly refresh = createWidgetRefresh(
		() => this.update(),
		() => this.renderWidgetNow(),
	);
	private shownLines: string[] | undefined;
	private shownRoster = "";
	private readonly collapse: PanelCollapse;
	private readonly busySpan: BusySpan;
	private unwatchCollapse: (() => void) | undefined;

	private readonly slot = createWidgetSlot("subagent-status", {
		onToggleClick: () => {
			if (this.latestCtx) this.collapse.toggle("agents", this.latestCtx.ui);
		},
	});

	constructor(
		getAgents: () => Iterable<RunningSubagent>,
		collapse: PanelCollapse = panelCollapse,
		busySpan: BusySpan = { since: undefined },
	) {
		this.getAgents = getAgents;
		this.collapse = collapse;
		this.busySpan = busySpan;
	}

	reset() {
		this.refresh.stop();
		this.shownLines = undefined;
		this.shownRoster = "";
		this.slot.forget();
		this.unwatchCollapse?.();
		this.unwatchCollapse = undefined;
	}

	attachContext(ctx: ExtensionContext) {
		this.latestCtx = ctx;
		this.shownLines = undefined;
		this.slot.forget();
		this.unwatchCollapse ??= this.collapse.watch("agents", () => {
			this.renderWidgetNow();

			return this.latestCtx?.mode === "tui" && (this.shownLines?.length ?? 0) > 0;
		});
		this.update();
	}

	detachContext() {
		this.reset();
		this.latestCtx = null;
	}

	resolveModelContextWindow(modelRef: string | undefined) {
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

	renderForTest(width = 120) {
		return this.renderSubagentWidget(
			{ terminal: { columns: width } },
			{
				fg: (_tone: string, text: string) => text,
				bold: (text: string) => text,
			},
		).lines;
	}

	refreshRunningSubagentStateForTest(agent: RunningSubagent) {
		this.refreshRunningSubagentState(agent);
	}

	update() {
		const agents = [...this.getAgents()];
		const roster = agents.map((agent) => `${agent.id}\t${agent.sessionFile}`).join("\n");

		if (roster !== this.shownRoster) {
			this.shownRoster = roster;
			rosterChanged();
		}

		if (!this.latestCtx?.hasUI) return;

		// WARNING: watch before reading, so a write after this read always wakes the widget.
		if (agents.length === 0) this.refresh.stop();
		else this.refresh.watch(this.inputFiles(agents));

		for (const agent of agents) {
			this.refreshRunningSubagentState(agent);
		}

		this.pruneVerifiedCandidateStats();

		this.renderWidgetNow();
	}

	private inputFiles(agents: RunningSubagent[]) {
		const files: string[] = [];

		for (const agent of agents) {
			if (agent.sessionFile) files.push(agent.sessionFile);

			if (!agent.verifiedRunDir) continue;
			files.push(verifiedRunFilePaths(agent.verifiedRunDir).manifest);

			for (const candidate of readVerifiedRunDisplay(agent.verifiedRunDir)?.candidates ?? []) {
				files.push(candidate.sessionFile);
			}
		}

		return files;
	}

	private pruneVerifiedCandidateStats() {
		const live = new Set<string>();

		for (const agent of this.getAgents()) {
			if (agent.verifiedRunDir) live.add(agent.verifiedRunDir);
		}

		for (const runDir of this.verifiedCandidateStats.keys()) {
			if (!live.has(runDir)) this.verifiedCandidateStats.delete(runDir);
		}
	}

	private candidateStats(agent: RunningSubagent, runDir: string, candidate: VerifiedCandidateDisplay) {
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

	startRefresh() {
		this.update();
	}

	private resolveContextLabel(
		provider: string | undefined,
		modelId: string | undefined,
		usage: SessionUsage | undefined,
		fallbackContextWindow?: number,
	) {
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

	private refreshRunningSubagentState(agent: RunningSubagent) {
		agent.taskPreview = firstNonEmptyLine(agent.title ?? agent.task, 46);

		try {
			if (!existsSync(agent.sessionFile)) return;
			const launchEntryCount = agent.launchEntryCount ?? 0;
			const earlier = this.transcriptReads.get(agent);
			const resumes = earlier?.launchEntryCount === launchEntryCount;
			let fold = resumes ? earlier.fold : createSessionStatsFold(launchEntryCount);
			let changed = !resumes;

			const cursor = readAppendedLines(agent.sessionFile, resumes ? earlier.cursor : undefined, {
				onRestart: () => {
					fold = createSessionStatsFold(launchEntryCount);
					changed = true;
				},
				onLine: (line) => {
					foldSessionLine(fold, line);
					changed = true;
				},
			});

			this.transcriptReads.set(agent, { cursor, fold, launchEntryCount });

			if (changed) this.applySessionStats(agent, fold);
		} catch {
			this.transcriptReads.delete(agent);

			if (agent.activity === undefined) {
				agent.activity = "starting…";
				agent.activityStartedAt = agent.startTime;
			}
		}
	}

	private applySessionStats(agent: RunningSubagent, fold: SessionStatsFold) {
		const step = sessionStatsOf(fold, agent.startTime);
		const contextSource = step.contextSource;

		agent.messageCount = step.messageCount;
		agent.toolUses = step.toolUses;
		agent.totalTokens = step.totalTokens;
		agent.contextTokens = contextTokensOf(contextSource);
		agent.contextLabel = this.resolveContextLabel(
			contextSource?.provider,
			contextSource?.model,
			contextSource?.usage,
			agent.modelContextWindow,
		);
		agent.lastAssistantText = step.lastAssistantText;
		agent.pendingToolCount = step.pendingToolCount;
		agent.activity = step.activity;
		agent.activityStartedAt = step.startedAt;
	}

	private renderSubagentWidget(tui: WidgetTuiLike, theme: WidgetThemeLike) {
		const agents = [...this.getAgents()];

		const starts = agents.map((agent) => agent.startTime);
		const busySince = followBusySpan(this.busySpan, starts);

		if (busySince === undefined) return { lines: [], nextLabelChangeAt: Number.POSITIVE_INFINITY };

		const width = tui?.terminal?.columns ?? getTerminalColumns();
		const lineWidth = Math.max(1, width - 4);

		const frame: WidgetFrame = { theme, now: Date.now(), lineWidth, nextLabelChangeAt: Number.POSITIVE_INFINITY };
		const lines = this.renderAgentRows(agents, busySince, frame).map((line) => truncateToWidth(line, lineWidth));

		return { lines, nextLabelChangeAt: frame.nextLabelChangeAt };
	}

	private renderAgentRows(agents: RunningSubagent[], busySince: number, frame: WidgetFrame) {
		const { theme } = frame;

		const header =
			theme.fg("accent", "●") +
			" " +
			theme.fg("accent", "Agents") +
			theme.fg("dim", ` · ${agents.length} running · ${elapsedLabel(frame, busySince)}`);

		const collapsed = this.collapse.isCollapsed("agents");
		const top = panelHeader(header, collapsed, frame.lineWidth, (text) => theme.fg("muted", text));

		// WARNING: README (subagent widget): a collapsed panel keeps only its header and drops every other row, the overflow row too; a narrow width cuts the header, not the mark.
		if (collapsed) return [top];

		const lines: string[] = [];
		const maxVisibleAgents = Math.floor((MAX_WIDGET_LINES - 2) / LINES_PER_AGENT);
		const visibleAgents = agents.length > maxVisibleAgents ? agents.slice(0, maxVisibleAgents) : agents;
		const hiddenCount = agents.length - visibleAgents.length;

		const displays = visibleAgents.map((agent) =>
			agent.verifiedRunDir ? readVerifiedRunDisplay(agent.verifiedRunDir) : null,
		);

		const ordinaryLines = displays.filter((display) => display === null).length * LINES_PER_AGENT;

		const verifiedGroupBudget = Math.max(visibleAgents.length * 2, MAX_WIDGET_LINES - 1 - 1 - ordinaryLines);

		let verifiedGroupsLeft = displays.filter((display) => display !== null).length;
		let verifiedBudgetUsed = 0;
		let candidatesTruncated = false;

		lines.push(top);

		for (const [i, agent] of visibleAgents.entries()) {
			const { connector, childConnector } = agentConnectors(i, visibleAgents.length);
			const display = displays[i];

			if (display && agent.verifiedRunDir) {
				const groupBudget = Math.max(2, Math.floor((verifiedGroupBudget - verifiedBudgetUsed) / verifiedGroupsLeft));

				verifiedGroupsLeft--;

				const group = this.renderVerifiedGroup(
					frame,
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

			lines.push(...this.ordinaryAgentLines(agent, frame, connector, childConnector));
		}

		const hint = overflowHint(theme, hiddenCount, candidatesTruncated);

		if (hint) lines.push(hint);

		return lines;
	}

	private ordinaryAgentLines(agent: RunningSubagent, frame: WidgetFrame, connector: string, childConnector: string) {
		const { theme } = frame;
		const stats = ordinaryStatsParts(agent);

		const header =
			theme.fg("dim", connector) +
			` ${theme.fg("accent", WORKING_MARK)} ${theme.bold(agent.name)} ${renderAgentBadge(theme, agent)}` +
			(stats.length > 0 ? ` ${theme.fg("dim", "·")} ${theme.fg("dim", stats.join(" · "))}` : "");

		const lines = [header];

		const displayTitle = agent.taskPreview ?? firstNonEmptyLine(agent.title ?? agent.task, 46);

		if (displayTitle) {
			const modelSuffix = agent.modelRef ? theme.fg("dim", ` · ${agent.modelRef}`) : "";
			lines.push(theme.fg("dim", childConnector) + theme.fg("muted", `  ${displayTitle}`) + modelSuffix);
		}

		const step = currentStep(agent);
		const room = frame.lineWidth - visibleWidth(`${childConnector}  `);
		const activity = fitWithTail(step.text, elapsedTail(frame, step.startedAt), room);
		lines.push(theme.fg("dim", childConnector) + theme.fg("dim", `  ${activity}`));

		return lines;
	}

	private renderVerifiedGroup(
		frame: WidgetFrame,
		agent: RunningSubagent,
		runDir: string,
		display: NonNullable<ReturnType<typeof readVerifiedRunDisplay>>,
		connector: string,
		childConnector: string,
		linesLeft: number,
	) {
		const { theme } = frame;

		const header =
			theme.fg("dim", connector) +
			` ${theme.fg("accent", WORKING_MARK)} ${theme.bold(agent.name)} ${renderAgentBadge(theme, agent)}` +
			` ${theme.fg("dim", "·")} ${theme.fg("dim", `${display.candidateCount} attempts · ${verifiedPhase(display)}`)}`;

		const lines = [header];

		const baseRows = Math.max(1, linesLeft - 1);
		const rows = this.candidateRows(agent, runDir, display, frame);

		if (display.state === "verifying") {
			rows.push({ label: "verifier", detail: [`ranking ${display.candidateCount} traces…`], dim: false });
		}

		const visibleRows = rows.slice(0, rows.length > baseRows ? baseRows - 1 : baseRows);

		for (const [i, row] of visibleRows.entries()) {
			lines.push(
				attemptRowLine(frame, childConnector, row, i === visibleRows.length - 1 && visibleRows.length === rows.length),
			);
		}

		const hiddenRows = rows.length - visibleRows.length;

		if (hiddenRows > 0) {
			const noun = hiddenRows === 1 ? "attempt" : "attempts";
			lines.push(theme.fg("muted", `${childConnector}  ... (+${hiddenRows} more ${noun})`));
		}

		return { lines, truncated: hiddenRows > 0 };
	}

	private candidateRows(
		agent: RunningSubagent,
		runDir: string,
		display: NonNullable<ReturnType<typeof readVerifiedRunDisplay>>,
		frame: WidgetFrame,
	) {
		const rows: AttemptRow[] = [];

		for (const candidate of display.candidates) {
			const stats = this.candidateStats(agent, runDir, candidate);
			const step = candidate.settled ? undefined : currentStep(stats);
			const detail: string[] = [step?.text ?? settledState(candidate)];

			const toolUses = stats.toolUses ?? 0;

			if (toolUses > 0) detail.push(`${toolUses} tool use${toolUses === 1 ? "" : "s"}`);

			if (stats.contextLabel) detail.push(stats.contextLabel);
			rows.push({
				label: `attempt ${candidate.index}`,
				detail,
				stepTail: step ? elapsedTail(frame, step.startedAt) : undefined,
				dim: candidate.settled,
			});
		}

		return rows;
	}

	private renderWidgetNow() {
		if (!this.latestCtx?.hasUI) return;
		// WARNING: SAFETY: the SDK theme's fg takes ThemeColor names; this widget passes only "accent", "dim" and "muted".
		const theme = this.latestCtx.ui.theme as WidgetThemeLike;

		const { lines, nextLabelChangeAt } = this.renderSubagentWidget(
			{ terminal: { columns: getTerminalColumns() } },
			theme,
		);

		this.refresh.armLabelChange(nextLabelChangeAt);

		// WARNING: each redraw makes Pi redraw its screen; skip it when the text did not change.
		if (sameLines(this.shownLines, lines)) return;

		this.shownLines = lines;

		// WARNING: only the TUI takes a component; RPC mode forwards text lines and drops a factory without a word.
		if (this.latestCtx.mode !== "tui") {
			this.latestCtx.ui.setWidget("subagent-status", lines.length ? lines : undefined, { placement: "aboveEditor" });
		} else if (lines.length === 0) this.slot.clear();
		else this.slot.show(this.latestCtx.ui, textPanel(lines));
	}
}
