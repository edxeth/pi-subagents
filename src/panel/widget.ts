import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";
import { type BusySpan, followBusySpan } from "./busy-span.ts";
import { formatElapsedSince, nextElapsedChangeAt } from "../text/elapsed-format.ts";
import { rosterChanged } from "../agents/roster-change.ts";
import type { PanelCollapse } from "./panel-collapse.ts";
import { type PanelPalette, panelPalette, SEPARATOR, type WidgetThemeLike } from "./panel-palette.ts";
import { createWidgetRefresh } from "./widget-refresh.ts";
import { withStopMark } from "./stop-mark.ts";
import { createWidgetSlot, PANEL_KEYS, textPanel } from "./widget-slot.ts";
import { registeredContextWindow } from "./model-context-window.ts";
import {
	agentHeader,
	getTerminalColumns,
	type AttemptRow,
	attemptRowLine,
	ordinaryStatsParts,
	overflowHint,
	stepLine,
	taskPreviewOf,
	toolUseFacts,
} from "./widget-format.ts";
import { createTranscriptReader, type TranscriptRun } from "./widget-session-stats.ts";
import { readVerifiedRunDisplay, type VerifiedCandidateDisplay } from "../vf/widget.ts";
import { verifiedRunFilePaths } from "../vf/run/types.ts";
import type { RunningSubagent } from "../types.ts";

interface WidgetFrame {
	palette: PanelPalette;
	now: number;
	lineWidth: number;
	nextLabelChangeAt: number;
	headerRows: Map<number, RunningSubagent>;
}

type OpenAgentStop = (ctx: ExtensionContext, agent: RunningSubagent) => void;

type VerifiedRunDisplay = NonNullable<ReturnType<typeof readVerifiedRunDisplay>>;

const MAX_WIDGET_LINES = 10;

// WARNING: the heading and the overflow hint take the other two lines.
const AGENT_LINES = MAX_WIDGET_LINES - 2;

const LINES_PER_AGENT = 3;

const MIN_LINES_PER_VERIFIED_RUN = 2;

function settledState(candidate: VerifiedCandidateDisplay) {
	return candidate.exitCode === null || candidate.exitCode === 0 ? "done" : `exit ${candidate.exitCode}`;
}

function currentStep(agent: TranscriptRun) {
	return agent.activity === undefined
		? { text: "starting…", startedAt: agent.startTime }
		: { text: agent.activity, startedAt: agent.activityStartedAt };
}

function elapsedLabel(frame: WidgetFrame, from: number) {
	frame.nextLabelChangeAt = Math.min(frame.nextLabelChangeAt, nextElapsedChangeAt(from, frame.now));

	return formatElapsedSince(from, frame.now);
}

function stepElapsed(frame: WidgetFrame, startedAt: number | undefined) {
	return startedAt === undefined ? undefined : elapsedLabel(frame, startedAt);
}

function sameLines(left: readonly string[] | undefined, right: readonly string[]) {
	return left !== undefined && left.length === right.length && left.every((line, index) => line === right[index]);
}

function agentConnectors(index: number, count: number) {
	const isLast = index === count - 1;

	return { connector: isLast ? "└─" : "├─", childConnector: isLast ? "   " : "│  " };
}

export class SubagentWidgetManager {
	private latestCtx: ExtensionContext | null = null;
	private readonly getAgents: () => Iterable<RunningSubagent>;
	private readonly verifiedCandidateStats = new Map<string, Map<number, TranscriptRun>>();
	private readonly readTranscript = createTranscriptReader(() => this.latestCtx?.modelRegistry);
	private readonly refresh = createWidgetRefresh(
		() => this.update(),
		() => this.renderWidgetNow(),
	);
	private shownLines: string[] | undefined;
	private shownRoster = "";
	private readonly collapse: PanelCollapse;
	private readonly busySpan: BusySpan;
	private unwatchCollapse: (() => void) | undefined;
	private openStop: OpenAgentStop | undefined;
	// WARNING: the agent whose first row is at each index: of the newest lines, and of the lines Pi drew last. They hold the run itself, as ids are short and can repeat. A click means what was on screen, never a frame that is still to be drawn.
	private headerRows: ReadonlyMap<number, RunningSubagent> = new Map();
	private drawnHeaderRows: ReadonlyMap<number, RunningSubagent> = new Map();

	private readonly slot = createWidgetSlot<RunningSubagent>("agents", {
		onToggleClick: () => {
			if (this.latestCtx) this.collapse.toggle("agents", this.latestCtx.ui);
		},
		stopAt: (row) => this.drawnHeaderRows.get(row),
		onStopClick: (agent) => {
			if (this.latestCtx) this.openStop?.(this.latestCtx, agent);
		},
	});

	constructor(getAgents: () => Iterable<RunningSubagent>, collapse: PanelCollapse, busySpan: BusySpan) {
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

	// WARNING: the rows show [x] only once /subagents, which owns the stop form, has registered here.
	openStopWith(open: OpenAgentStop) {
		this.openStop = open;
	}

	attachContext(ctx: ExtensionContext) {
		this.latestCtx = ctx;
		this.shownLines = undefined;
		this.slot.forget();
		this.unwatchCollapse ??= this.collapse.watch("agents", () => {
			this.renderWidgetNow();

			return this.slot.isShown();
		});
		this.update();
	}

	detachContext() {
		this.reset();
		this.latestCtx = null;
	}

	resolveModelContextWindow(modelRef: string | undefined) {
		return modelRef ? registeredContextWindow(this.latestCtx?.modelRegistry, modelRef) : undefined;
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
				startTime: agent.startTime,
				sessionFile: candidate.sessionFile,
				modelContextWindow: agent.modelContextWindow,
			};
			byIndex.set(candidate.index, stats);
		}

		this.readTranscript(stats);

		return stats;
	}

	refreshRunningSubagentState(agent: RunningSubagent) {
		agent.taskPreview = taskPreviewOf(agent);
		this.readTranscript(agent);
	}

	renderSubagentWidget(width: number, theme: WidgetThemeLike) {
		const agents = [...this.getAgents()];

		const starts = agents.map((agent) => agent.startTime);
		const busySince = followBusySpan(this.busySpan, starts);

		const headerRows = new Map<number, RunningSubagent>();

		if (busySince === undefined) return { lines: [], nextLabelChangeAt: Number.POSITIVE_INFINITY, headerRows };

		const lineWidth = Math.max(1, width - 4);

		const frame: WidgetFrame = {
			palette: panelPalette(theme, "agents"),
			now: Date.now(),
			lineWidth,
			nextLabelChangeAt: Number.POSITIVE_INFINITY,
			headerRows,
		};

		const lines = this.renderAgentRows(agents, busySince, frame).map((line) => truncateToWidth(line, lineWidth, "…"));

		return { lines, nextLabelChangeAt: frame.nextLabelChangeAt, headerRows };
	}

	private renderAgentRows(agents: RunningSubagent[], busySince: number, frame: WidgetFrame) {
		const { palette } = frame;
		const facts = [`${agents.length} running`, elapsedLabel(frame, busySince)];
		const collapsed = this.collapse.isCollapsed("agents");
		const top = palette.heading("Agents", facts, collapsed, frame.lineWidth);

		// WARNING: a collapsed panel keeps only its header and drops every other row, the overflow row too; a narrow width cuts the header, not the mark.
		if (collapsed) return [top];

		const lines: string[] = [];
		const maxVisibleAgents = Math.floor(AGENT_LINES / LINES_PER_AGENT);
		const visibleAgents = agents.length > maxVisibleAgents ? agents.slice(0, maxVisibleAgents) : agents;
		const hiddenCount = agents.length - visibleAgents.length;

		const displays = visibleAgents.map((agent) =>
			agent.verifiedRunDir ? readVerifiedRunDisplay(agent.verifiedRunDir) : null,
		);

		const ordinaryLines = displays.filter((display) => display === null).length * LINES_PER_AGENT;

		const verifiedGroupBudget = Math.max(
			visibleAgents.length * MIN_LINES_PER_VERIFIED_RUN,
			AGENT_LINES - ordinaryLines,
		);

		let verifiedGroupsLeft = displays.filter((display) => display !== null).length;
		let verifiedBudgetUsed = 0;
		let candidatesTruncated = false;

		lines.push(top);

		for (const [i, agent] of visibleAgents.entries()) {
			const { connector, childConnector } = agentConnectors(i, visibleAgents.length);
			const display = displays[i];

			frame.headerRows.set(lines.length, agent);

			if (display && agent.verifiedRunDir) {
				const groupBudget = Math.max(
					MIN_LINES_PER_VERIFIED_RUN,
					Math.floor((verifiedGroupBudget - verifiedBudgetUsed) / verifiedGroupsLeft),
				);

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

		const hint = overflowHint(palette, hiddenCount, candidatesTruncated);

		if (hint) lines.push(hint);

		return lines;
	}

	private ordinaryAgentLines(agent: RunningSubagent, frame: WidgetFrame, connector: string, childConnector: string) {
		const { palette } = frame;
		const lines = [agentHeader(palette, connector, agent, ordinaryStatsParts(agent))];
		const displayTitle = taskPreviewOf(agent);

		if (displayTitle) {
			const modelSuffix = agent.modelRef ? palette.secondary(`${SEPARATOR}${agent.modelRef}`) : "";
			lines.push(palette.secondary(childConnector) + palette.text(`  ${displayTitle}`) + modelSuffix);
		}

		const step = currentStep(agent);
		const room = frame.lineWidth - visibleWidth(`${childConnector}  `);
		const activity = stepLine(palette, step.text, stepElapsed(frame, step.startedAt), room);
		lines.push(`${palette.secondary(childConnector)}  ${activity}`);

		return lines;
	}

	private renderVerifiedGroup(
		frame: WidgetFrame,
		agent: RunningSubagent,
		runDir: string,
		display: VerifiedRunDisplay,
		connector: string,
		childConnector: string,
		linesLeft: number,
	) {
		const { palette } = frame;

		const phase = display.state === "provisioning" ? "starting" : display.state;
		const lines = [agentHeader(palette, connector, agent, [`${display.candidateCount} attempts`, phase])];

		const baseRows = Math.max(1, linesLeft - 1);
		const rows = this.candidateRows(agent, runDir, display, frame);

		if (display.state === "verifying") {
			rows.push({ label: "verifier", detail: [`ranking ${display.candidateCount} traces…`], dim: false });
		}

		const visibleRows = rows.slice(0, rows.length > baseRows ? baseRows - 1 : baseRows);

		for (const [i, row] of visibleRows.entries()) {
			lines.push(
				attemptRowLine(
					palette,
					frame.lineWidth,
					childConnector,
					row,
					i === visibleRows.length - 1 && visibleRows.length === rows.length,
				),
			);
		}

		const hiddenRows = rows.length - visibleRows.length;

		if (hiddenRows > 0) {
			const noun = hiddenRows === 1 ? "attempt" : "attempts";
			lines.push(palette.secondary(`${childConnector}  ... (+${hiddenRows} more ${noun})`));
		}

		return { lines, truncated: hiddenRows > 0 };
	}

	private candidateRows(agent: RunningSubagent, runDir: string, display: VerifiedRunDisplay, frame: WidgetFrame) {
		const rows: AttemptRow[] = [];

		for (const candidate of display.candidates) {
			const stats = this.candidateStats(agent, runDir, candidate);
			const step = candidate.settled ? undefined : currentStep(stats);
			const context = stats.contextLabel ? [stats.contextLabel] : [];
			const detail = [step?.text ?? settledState(candidate), ...toolUseFacts(stats), ...context];

			rows.push({
				label: `attempt ${candidate.index}`,
				detail,
				elapsed: step ? stepElapsed(frame, step.startedAt) : undefined,
				dim: candidate.settled,
			});
		}

		return rows;
	}

	private renderWidgetNow() {
		if (!this.latestCtx?.hasUI) return;
		// WARNING: SAFETY: the SDK theme's fg and style take ThemeColor and ThemeBg names; this widget colors only through panel-palette.ts, which passes the Pi theme tokens it lists (toneTokens, TINT_BASE) and colors mixed from them.
		const theme = this.latestCtx.ui.theme as WidgetThemeLike;

		const { lines, nextLabelChangeAt, headerRows } = this.renderSubagentWidget(getTerminalColumns(), theme);

		this.headerRows = headerRows;

		this.refresh.armLabelChange(nextLabelChangeAt);

		// WARNING: each redraw makes Pi redraw its screen; skip it when the text did not change.
		if (sameLines(this.shownLines, lines)) return;

		this.shownLines = lines;

		// WARNING: only the TUI takes a component; RPC mode forwards text lines and drops a factory without a word.
		if (this.latestCtx.mode !== "tui") {
			this.latestCtx.ui.setWidget(PANEL_KEYS.agents, lines.length ? lines : undefined, { placement: "aboveEditor" });
		} else if (lines.length === 0) this.slot.clear();
		else {
			this.slot.show(this.latestCtx.ui, (width, clickable) => {
				this.drawnHeaderRows = this.headerRows;

				return textPanel(clickable && this.openStop ? this.stoppableLines(lines, width, theme) : lines)(width);
			});
		}
	}

	// WARNING: marks go on at the width Pi draws with, which a scrollbar can make narrower than the terminal; textPanel pads one cell on each side.
	private stoppableLines(lines: readonly string[], width: number, theme: WidgetThemeLike) {
		const palette = panelPalette(theme, "agents");

		return lines.map((line, row) => (this.headerRows.has(row) ? withStopMark(line, width - 2, palette) : line));
	}
}
