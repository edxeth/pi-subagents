import type { Theme } from "@earendil-works/pi-coding-agent";
import { ORCHESTRATOR_MODE_VARIABLE } from "./orchestrator-config.ts";
import type { OrchestratorSnapshot } from "./orchestrator-controller.ts";
import { blockedStatusSuffix, blockedStatusText } from "./orchestrator-guard.ts";
import { fitLine, renderScrollbar, wrapPlainText } from "../text/overlay-rows.ts";

export type OrchestratorTheme = Pick<Theme, "fg" | "bg">;

type OrchestratorActionId = "session-toggle" | "session-fresh" | "default-toggle";

interface OrchestratorAction {
	id: OrchestratorActionId;
	label: string;
	disabled: boolean;
	targetMode: boolean;
}

interface SessionAction extends OrchestratorAction {
	description: string;
}

interface LineStyle {
	tone?: Parameters<Theme["fg"]>[0];
	actionId?: OrchestratorActionId;
}

interface LayoutLine extends LineStyle {
	text: string;
}

const MIN_WRAP_WIDTH = 8;

const MAX_WRAP_LINES = Number.MAX_SAFE_INTEGER;

const MAX_STATUS_LINES = 4;

function modeLabel(enabled: boolean) {
	return enabled ? "On" : "Off";
}

function getSessionActions(snapshot: OrchestratorSnapshot) {
	const disabled = snapshot.blockedReason !== null;
	const targetMode = !snapshot.currentMode;

	return [
		{
			id: "session-toggle",
			label: snapshot.currentMode ? "Disable in this session" : "Enable in this session",
			disabled,
			targetMode,
			description: "In-place: keeps conversation/context; prompt/tool changes may reduce cache reuse.",
		},
		{
			id: "session-fresh",
			label: snapshot.currentMode ? "Start a fresh normal session…" : "Start a fresh orchestrator session…",
			disabled,
			targetMode,
			description: "Fresh: empty conversation; old session remains available via /resume.",
		},
	] satisfies SessionAction[];
}

function getDefaultAction(snapshot: OrchestratorSnapshot) {
	return {
		id: "default-toggle",
		label: "Default for new sessions: " + modeLabel(snapshot.savedGlobalDefault),
		disabled: false,
		targetMode: !snapshot.savedGlobalDefault,
	} satisfies OrchestratorAction;
}

export function getOrchestratorActions(snapshot: OrchestratorSnapshot) {
	return [...getSessionActions(snapshot), getDefaultAction(snapshot)] satisfies OrchestratorAction[];
}

// WARNING: draws from the nearest scroll offset that shows the selected action, and returns it for the next draw.
export function renderOrchestrator(
	snapshot: OrchestratorSnapshot,
	selectedIndex: number,
	previousScroll: number,
	theme: OrchestratorTheme,
	width: number,
	maxHeight: number,
	localError?: string,
) {
	const { statusLines, lines, actionHeight } = buildLayout(snapshot, width, maxHeight, localError);
	const selectedId = getOrchestratorActions(snapshot)[selectedIndex]?.id;
	const scroll = scrollToAction(lines, selectedId, previousScroll, actionHeight);
	const clampedScroll = clampScroll(scroll, lines.length, actionHeight);
	const contentWidth = Math.max(1, width - 2);

	const renderLine = (line: LayoutLine, gutter: string) => {
		const text = fitLine(line.tone ? theme.fg(line.tone, line.text) : line.text, contentWidth);
		const selected = line.actionId !== undefined && line.actionId === selectedId;

		return fitLine((selected ? theme.bg("selectedBg", text) : text) + " " + gutter, width);
	};

	const drawn = [
		...statusLines.map((line) => renderLine(line, " ")),
		...lines
			.slice(clampedScroll, clampedScroll + actionHeight)
			.map((line, index) => renderLine(line, renderScrollbar(index, actionHeight, lines.length, clampedScroll, theme))),
	];

	return { lines: drawn, scroll };
}

function scrollToAction(
	lines: readonly LayoutLine[],
	selectedId: OrchestratorActionId | undefined,
	scroll: number,
	actionHeight: number,
) {
	const start = lines.findIndex((line) => line.actionId !== undefined && line.actionId === selectedId);

	if (start < 0) return 0;

	if (start < scroll) return start;

	if (start >= scroll + actionHeight) return start - actionHeight + 1;

	return clampScroll(scroll, lines.length, actionHeight);
}

export function renderOrchestratorConfirmation(
	targetMode: boolean,
	confirmed: boolean,
	theme: OrchestratorTheme,
	width: number,
	maxHeight: number,
) {
	const target = targetMode ? "orchestrator" : "normal";
	const selected = (text: string, isSelected: boolean) => (isSelected ? theme.bg("selectedBg", text) : text);

	if (maxHeight <= 1) {
		return [fitLine(` ${target} session: ${selected("Cancel", !confirmed)} / ${selected("Start", confirmed)}`, width)];
	}

	const title = " " + theme.fg("warning", "Start a fresh " + target + " session?");
	const buttons = "  " + selected(" Cancel ", !confirmed) + "  " + selected(" Start ", confirmed);

	const explanation = wrapPlainText(
		"  Fresh session: empty conversation; this session remains available via /resume.",
		Math.max(MIN_WRAP_WIDTH, width - 2),
		MAX_WRAP_LINES,
	).map((line) => "  " + theme.fg("muted", line));

	const lines = [title, ...explanation, "", buttons];

	return (lines.length <= maxHeight ? lines : [title, buttons]).map((line) => fitLine(line, width));
}

function wrapLines(text: string, width: number, style: LineStyle = {}, indent = 0) {
	return wrapPlainText(text, Math.max(MIN_WRAP_WIDTH, width - indent), MAX_WRAP_LINES).map(
		(line) => ({ text: " ".repeat(indent) + line, tone: style.tone, actionId: style.actionId }) satisfies LayoutLine,
	);
}

function parentStatusLine(snapshot: OrchestratorSnapshot, width: number) {
	const state = snapshot.parentIdle ? "idle" : "busy";

	if (width < 20) return `P:${state} k:${snapshot.runningSubagents}`;

	if (width < 32) return `Parent ${state} · kids ${snapshot.runningSubagents}`;

	if (width < 40) return `Parent ${state} · children ${snapshot.runningSubagents}`;

	return "Parent: " + state + " · Running children: " + snapshot.runningSubagents;
}

function sessionActionLines(action: SessionAction, width: number) {
	const label = action.label + (action.disabled ? " (unavailable)" : "");

	return [
		...wrapLines(label, width, { tone: action.disabled ? "dim" : "text", actionId: action.id }, 2),
		...wrapLines(action.description, width, { tone: "muted", actionId: action.id }, 4),
	];
}

function globalPreferenceLines(snapshot: OrchestratorSnapshot, width: number, localError: string | undefined) {
	const { id, label } = getDefaultAction(snapshot);
	const saved = modeLabel(snapshot.savedGlobalDefault);
	const error = localError ?? snapshot.persistenceError ?? snapshot.globalConfigError;

	const lines: LayoutLine[] = [
		...wrapLines("Global preference", width, { tone: "accent" }),
		...wrapLines(width < 20 ? `Default: ${saved}` : label, width, { tone: "text", actionId: id }, 2),
	];

	if (error) lines.push(...wrapLines("Error: " + error, width, { tone: "error", actionId: id }));

	lines.push(
		...wrapLines(`saved: ${saved} · effective: ${modeLabel(snapshot.effectiveGlobalDefault)}`, width, {
			tone: "muted",
		}),
	);

	if (snapshot.effectiveGlobalDefaultSource === "env") {
		lines.push(
			...wrapLines(`${ORCHESTRATOR_MODE_VARIABLE} override is controlling the effective default.`, width, {
				tone: "warning",
			}),
		);
	} else if (snapshot.effectiveGlobalDefaultSource === "invalid-env") {
		lines.push(
			...wrapLines(`${ORCHESTRATOR_MODE_VARIABLE} override is invalid; using the safe default.`, width, {
				tone: "warning",
			}),
		);
	}

	lines.push(...wrapLines("Changing this default does not switch the current session.", width, { tone: "muted" }));

	return lines;
}

function buildStatusLines(snapshot: OrchestratorSnapshot, width: number) {
	const { blockedReason } = snapshot;

	return [
		...wrapLines("Current session: " + modeLabel(snapshot.currentMode), width, { tone: "accent" }),
		...(blockedReason ? wrapLines(blockedStatusText(blockedReason, width), width, { tone: "warning" }) : []),
		...wrapLines(parentStatusLine(snapshot, width), width),
		...(width >= 32 ? wrapLines("Delegate-only: coordination tools only.", width, { tone: "muted" }) : []),
	] satisfies LayoutLine[];
}

function selectStatusLines(snapshot: OrchestratorSnapshot, statusLines: LayoutLine[], height: number, width: number) {
	if (height <= 1) return [];
	const maxStatusLines = Math.max(1, Math.min(MAX_STATUS_LINES, height - 3));

	if (maxStatusLines === 1 && statusLines.length > 1 && snapshot.blockedReason) {
		const text = statusLines[0].text + " · " + blockedStatusSuffix(snapshot.blockedReason, width);

		return [{ text, tone: "warning" }] satisfies LayoutLine[];
	}

	return statusLines.slice(0, maxStatusLines);
}

function buildLayout(snapshot: OrchestratorSnapshot, width: number, maxHeight: number, localError?: string) {
	const wrapWidth = Math.max(MIN_WRAP_WIDTH, width - 2);
	const statusLines = selectStatusLines(snapshot, buildStatusLines(snapshot, wrapWidth), maxHeight, width);

	const lines: LayoutLine[] = [
		...wrapLines("Session actions", wrapWidth, { tone: "accent" }),
		...getSessionActions(snapshot).flatMap((action) => sessionActionLines(action, wrapWidth)),
		{ text: "" },
		...globalPreferenceLines(snapshot, wrapWidth, localError),
	];

	return { statusLines, lines, actionHeight: Math.max(1, maxHeight - statusLines.length) };
}

function clampScroll(scroll: number, totalLines: number, height: number) {
	return Math.max(0, Math.min(scroll, Math.max(0, totalLines - height)));
}
