import { type AgentDefaults, loadAgentDefaults } from "../../agents/definitions.ts";
import { completedSubagentResults, runningSubagents } from "../../runtime/state.ts";
import { stopRunningSubagent } from "../../runtime/wiring.ts";
import { getEntries } from "../../session/session.ts";
import { isJsonObject, type JsonObject } from "../../session/session-json.ts";
import { readSubagentLaunchMetadata } from "../../session/launch-metadata-reader.ts";
import type { StoredSubagentLaunchMetadata } from "../../session/session-files.ts";
import type { CompletedSubagentResult, RunningSubagent } from "../../types.ts";
import {
	compactStats,
	completedRuntimeSection,
	readCompletedSessionStats,
	type RecoveredResultDetails,
	recoverResultDetails,
	recoverSummary,
} from "./completed-session.ts";
import { compactCount, firstLine, formatElapsedSeconds, formatElapsedSince } from "./render-helpers.ts";
import type { DetailSection, OverlayContext, OverlayItem, ThemeTone } from "./render-types.ts";

// ─── Section building ───────────────────────────────────────────────────────

export type AgentDetailDefaults = AgentDefaults & {
	name?: string;
	description?: string;
};

const SECTION_FIELDS = [
	{
		title: "Identity",
		fields: ["name", "description", "agent file"],
	},
	{
		title: "Runtime",
		fields: ["mode", "session-mode", "async", "auto-exit", "parent-close", "no-session", "timeout", "launched"],
	},
	{
		title: "Model",
		fields: ["model", "thinking", "resolved", "allow-model-override", "override-model", "override-thinking"],
	},
	{
		title: "Workspace",
		fields: ["cwd", "trust-project", "flags", "env"],
	},
	{
		title: "Capabilities",
		fields: [
			"tools",
			"deny-tools",
			"extensions",
			"skills",
			"inject-skills",
			"spawning",
			"no-context-files",
			"inherit-append-system",
		],
	},
];

function none(value?: string | null): string {
	return value && value.trim() ? value : "none";
}

function inherited(value?: string | null): string {
	return value && value.trim() ? value : "default";
}

/** First argument that is neither null nor undefined — the `??` chain the detail fields repeat. */
function firstDefined<T>(...values: readonly (T | null | undefined)[]): T | undefined {
	for (const value of values) {
		if (value !== null && value !== undefined) return value;
	}

	return undefined;
}

/** A boolean the managed launch record owns when present: its own value applies even unset. */
function managedOrDefinitionBool(
	meta: StoredSubagentLaunchMetadata | undefined,
	managed: boolean | undefined,
	definition: boolean | undefined,
): string {
	return String(meta ? (managed ?? false) : (definition ?? false));
}

/** A boolean only the definition side may default; a managed record's own value wins outright. */
function managedBool(
	meta: StoredSubagentLaunchMetadata | undefined,
	managed: boolean | undefined,
	definition: boolean | undefined,
	fallback: boolean,
): string {
	return String(meta ? managed : (definition ?? fallback));
}

/** The "90s / idle 30s (report)" timeout line, or "none" when no budget is set. */
function formatBudgetLine(defs: AgentDetailDefaults | null, meta: StoredSubagentLaunchMetadata | undefined): string {
	// Read each side once: an absent record and a null definition both behave as empty.
	const metaFields: Partial<StoredSubagentLaunchMetadata> = meta ?? {};
	const defFields: Partial<AgentDetailDefaults> = defs ?? {};
	const wallClock = firstDefined(metaFields.timeout, defFields.timeout);
	const idle = firstDefined(metaFields.idleTimeout, defFields.idleTimeout);
	const budgets = [wallClock ? `${wallClock}s` : "", idle ? `idle ${idle}s` : ""].filter(Boolean);

	if (budgets.length === 0) return "none";

	const onTimeout = firstDefined(metaFields.onTimeout, defFields.onTimeout, "report");

	return `${budgets.join(" / ")} (${onTimeout})`;
}

/** Fold flat label/value pairs into the titled sections that have at least one field. */
function assembleSections(fields: Array<{ label: string; value: string }>): DetailSection[] {
	return SECTION_FIELDS.flatMap((section) => {
		const sectionFields = section.fields.flatMap((label) => {
			const field = fields.find((candidate) => candidate.label === label);

			return field ? [field] : [];
		});

		return sectionFields.length > 0 ? [{ title: section.title, fields: sectionFields }] : [];
	});
}

/** A detail field the agent actually carries; `undefined` omits the row. */
type DetailFieldValue = (
	defs: AgentDetailDefaults | null,
	meta: StoredSubagentLaunchMetadata | undefined,
) => string | undefined;

function isModelOverrideSource(meta: StoredSubagentLaunchMetadata | undefined): boolean {
	return meta?.modelSource === "launch-override" || meta?.modelSource === "resume-override";
}

/**
 * Every detail field the agent view can show, in SECTION_FIELDS order. Each
 * `value` reads exactly the launch record and definition the original push
 * sequence read; returning undefined keeps conditional rows (launched,
 * resolved, overrides) absent instead of empty.
 */
const DETAIL_FIELD_SOURCES: Array<{ label: string; value: DetailFieldValue }> = [
	{ label: "name", value: (defs, meta) => firstDefined(meta?.name, defs?.name, "—") ?? "—" },
	{ label: "description", value: (defs) => firstDefined(defs?.description, "—") ?? "—" },
	{ label: "agent file", value: (defs) => firstDefined(defs?.path, "—") ?? "—" },
	{ label: "mode", value: (defs, meta) => firstDefined(meta?.mode, defs?.mode, "interactive") ?? "interactive" },
	{
		label: "session-mode",
		value: (defs, meta) => firstDefined(meta?.sessionMode, defs?.sessionMode, "lineage-only") ?? "lineage-only",
	},
	{ label: "async", value: (defs, meta) => managedBool(meta, meta?.async, defs?.async, true) },
	{ label: "auto-exit", value: (defs, meta) => managedOrDefinitionBool(meta, meta?.autoExit, defs?.autoExit) },
	{
		label: "parent-close",
		value: (defs, meta) => firstDefined(meta?.parentClosePolicy, defs?.parentClosePolicy, "terminate") ?? "terminate",
	},
	{ label: "no-session", value: (defs, meta) => managedBool(meta, meta?.noSession, defs?.noSession, false) },
	{ label: "timeout", value: (defs, meta) => formatBudgetLine(defs, meta) },
	{
		label: "launched",
		value: (_defs, meta) => (meta ? (meta.timestamp ? new Date(meta.timestamp).toLocaleString() : "—") : undefined),
	},
	{ label: "model", value: (defs, meta) => inherited(firstDefined(meta?.definitionModel, defs?.model, meta?.model)) },
	{
		label: "thinking",
		value: (defs, meta) => inherited(firstDefined(meta?.definitionThinking, defs?.thinking, meta?.thinking)),
	},
	{ label: "resolved", value: (_defs, meta) => meta?.modelRef || undefined },
	{
		label: "allow-model-override",
		value: (defs, meta) => managedOrDefinitionBool(meta, meta?.allowModelOverride, defs?.allowModelOverride),
	},
	{
		label: "override-model",
		value: (_defs, meta) => (isModelOverrideSource(meta) ? inherited(meta?.model) : undefined),
	},
	{
		label: "override-thinking",
		value: (_defs, meta) => (isModelOverrideSource(meta) ? inherited(meta?.thinking) : undefined),
	},
	{ label: "cwd", value: (defs, meta) => firstDefined(meta?.cwd, defs?.cwd, "parent cwd") ?? "parent cwd" },
	{
		label: "trust-project",
		value: (defs, meta) => managedOrDefinitionBool(meta, meta?.trustProject, defs?.trustProject),
	},
	{ label: "flags", value: (defs, meta) => none(firstDefined(meta?.flags, defs?.flags)) },
	{ label: "env", value: (defs, meta) => none(firstDefined(meta?.env, defs?.env)) },
	{ label: "tools", value: (defs, meta) => firstDefined(meta?.tools, defs?.tools, "all") ?? "all" },
	{ label: "deny-tools", value: (defs) => none(defs?.denyTools) },
	{
		label: "extensions",
		value: (_defs, meta) => (meta?.extensions?.length ? meta.extensions.join(", ") : "all"),
	},
	{ label: "skills", value: (defs, meta) => firstDefined(meta?.skills, defs?.skills, "all") ?? "all" },
	{ label: "inject-skills", value: (defs, meta) => none(firstDefined(meta?.injectSkills, defs?.injectSkills)) },
	{
		label: "spawning",
		value: (defs) => (Array.isArray(defs?.spawning) ? defs.spawning.join(",") : String(defs?.spawning ?? false)),
	},
	{
		label: "no-context-files",
		value: (defs, meta) => managedBool(meta, meta?.noContextFiles, defs?.noContextFiles, false),
	},
	{
		label: "inherit-append-system",
		value: (defs, meta) => managedOrDefinitionBool(meta, meta?.inheritAppendSystem, defs?.inheritAppendSystem),
	},
];

/** Resolve every source row, dropping the ones whose value is absent. */
function resolveDetailFields(
	defs: AgentDetailDefaults | null,
	meta: StoredSubagentLaunchMetadata | undefined,
): Array<{ label: string; value: string }> {
	const fields: Array<{ label: string; value: string }> = [];

	for (const source of DETAIL_FIELD_SOURCES) {
		const value = source.value(defs, meta);

		if (value !== undefined) fields.push({ label: source.label, value });
	}

	return fields;
}

export function buildSections(defs: AgentDetailDefaults | null, meta?: StoredSubagentLaunchMetadata): DetailSection[] {
	return assembleSections(resolveDetailFields(defs, meta));
}

/** A runtime section field the running subagent actually carries; `undefined` omits the row. */
type RuntimeFieldValue = (running: RunningSubagent) => string | undefined;

/** The context line: token/window ratio when both exist, else the child's own label. */
function runtimeContextValue(running: RunningSubagent): string | undefined {
	const ctxUsed = running.contextTokens ?? 0;
	const ctxW = running.modelContextWindow;

	if (ctxUsed > 0 && ctxW) return `${compactCount(ctxUsed)}/${compactCount(ctxW)}`;

	return running.contextLabel || undefined;
}

/** The fallback token count, shown only when no ratio or label claimed the context line. */
function runtimeTokensValue(running: RunningSubagent): string | undefined {
	const ctxUsed = running.contextTokens ?? 0;

	return ctxUsed > 0 && !running.modelContextWindow && !running.contextLabel ? compactCount(ctxUsed) : undefined;
}

/** Runtime rows in their fixed display order; each row drops itself when its value is absent. */
const RUNTIME_FIELD_SOURCES: Array<{ label: string; value: RuntimeFieldValue }> = [
	{ label: "elapsed", value: (running) => (running.startTime ? formatElapsedSince(running.startTime) : undefined) },
	{ label: "messages", value: (running) => (running.messageCount != null ? `${running.messageCount}` : undefined) },
	{ label: "tool uses", value: (running) => (running.toolUses != null ? `${running.toolUses}` : undefined) },
	{ label: "context", value: runtimeContextValue },
	{ label: "tokens", value: runtimeTokensValue },
	{ label: "activity", value: (running) => running.activity || undefined },
	{ label: "session", value: (running) => running.sessionFile || undefined },
	{ label: "pane", value: (running) => running.surface || undefined },
	{ label: "PID", value: (running) => (running.childProcess?.pid ? `${running.childProcess.pid}` : undefined) },
];

export function buildRuntimeSection(running: RunningSubagent): DetailSection {
	const fields: Array<{ label: string; value: string }> = [];

	for (const source of RUNTIME_FIELD_SOURCES) {
		const value = source.value(running);

		if (value !== undefined) fields.push({ label: source.label, value });
	}

	return { title: "Runtime", fields };
}

// ─── Safe helpers ───────────────────────────────────────────────────────────

function safeMeta(f: string): StoredSubagentLaunchMetadata | undefined {
	try {
		return readSubagentLaunchMetadata(f);
	} catch {
		return undefined;
	}
}

function safeDefs(a: string, cwd: string): AgentDetailDefaults | null {
	try {
		return loadAgentDefaults(a, undefined, cwd, (_h, b) => b);
	} catch {
		return null;
	}
}

interface StatusVisual {
	icon: string;
	color: ThemeTone;
	label: string;
}

function statusVisuals(status: "completed" | "cancelled" | "failed"): StatusVisual {
	if (status === "completed") return { icon: "✓", color: "success", label: "completed" };

	if (status === "cancelled") return { icon: "⚡", color: "warning", label: "cancelled" };

	return { icon: "✕", color: "error", label: "failed" };
}

// ─── Public item builders ───────────────────────────────────────────────────

/** Usage stats for a running item: tool count, context line, elapsed. */
function runningUsageStats(a: RunningSubagent): string[] {
	const stats: string[] = [];

	if (a.toolUses) stats.push(`${a.toolUses} tool${a.toolUses === 1 ? "" : "s"}`);
	const ctxUsed = a.contextTokens ?? 0;

	if (ctxUsed > 0 && a.modelContextWindow) {
		stats.push(`${compactCount(ctxUsed)}/${compactCount(a.modelContextWindow)} ctx`);
	} else if (a.contextLabel) {
		stats.push(a.contextLabel);
	} else if (ctxUsed > 0) {
		stats.push(`${compactCount(ctxUsed)} tokens`);
	}

	stats.push(formatElapsedSince(a.startTime));

	return stats;
}

/** The list item for one live run: detail sections, usage stats and its kill action. */
function runningListItem(a: RunningSubagent, ctx: OverlayContext): OverlayItem {
	const meta = safeMeta(a.sessionFile);
	const defs = a.agent ? safeDefs(a.agent, ctx.cwd) : null;
	const sections = buildSections(defs, meta);
	sections.push(buildRuntimeSection(a));

	return {
		id: a.id,
		icon: "●",
		iconColor: "accent",
		name: a.name,
		agent: a.agent,
		modelRef: a.modelRef ?? meta?.modelRef,
		stats: runningUsageStats(a),
		activity: a.activity ?? a.taskPreview ?? "starting…",
		detailSections: sections,
		canKill: true,
		canResume: false,
		sessionFile: a.sessionFile,
		onKill: async () => {
			// Operator surface: a human may cancel even a non-recipient's run.
			await stopRunningSubagent(a, { operator: true });
			ctx.ui.notify(`Stopped ${a.name}`, "info");
		},
	};
}

export function buildRunningItems(ctx: OverlayContext): OverlayItem[] {
	const items: OverlayItem[] = [];

	for (const a of runningSubagents.values()) {
		items.push(runningListItem(a, ctx));
	}

	return items;
}

/** The list item for one finished run the parent still holds in memory. */
function completedResultItem(r: CompletedSubagentResult, ctx: OverlayContext): OverlayItem {
	const visual = statusVisuals(r.status);

	const summary = r.errorMessage
		? `error: ${firstLine(r.errorMessage, 40)}`
		: r.summary
			? firstLine(r.summary, 40)
			: `exit ${r.exitCode}`;

	const sessionStats = readCompletedSessionStats(r.sessionFile);
	const meta = r.sessionFile ? safeMeta(r.sessionFile) : undefined;
	const defs = r.agent ? safeDefs(r.agent, ctx.cwd) : null;
	const sections = buildSections(defs, meta);
	sections.push(
		completedRuntimeSection({
			status: r.status,
			elapsed: r.elapsed,
			exitCode: r.exitCode,
			outputTokens: r.outputTokens,
			sessionFile: r.sessionFile,
			stats: sessionStats,
		}),
	);

	return {
		id: r.id,
		icon: visual.icon,
		iconColor: visual.color,
		name: r.name,
		agent: r.agent,
		modelRef: meta?.modelRef,
		status: r.status === "completed" ? undefined : visual.label,
		statusColor: r.status === "completed" ? undefined : visual.color,
		stats: [formatElapsedSeconds(r.elapsed), ...compactStats(sessionStats, r.outputTokens)],
		activity: summary,
		detailSections: sections,
		canKill: false,
		canResume: true,
		sessionFile: r.sessionFile,
	};
}

/** A recovered entry becomes an item only when it names a session nothing else already shows. */
function isNewRecoveredResult(
	recovered: RecoveredResultDetails | undefined,
	seen: ReadonlySet<string>,
	runningSessionFiles: ReadonlySet<string>,
): recovered is RecoveredResultDetails & { sessionFile: string } {
	return (
		!!recovered?.sessionFile && !seen.has(recovered.sessionFile) && !runningSessionFiles.has(recovered.sessionFile)
	);
}

/** The list item for a finished run recovered from the parent's own session log. */
function recoveredCompletedItem(
	entry: JsonObject,
	recovered: RecoveredResultDetails & { sessionFile: string },
	ctx: OverlayContext,
): OverlayItem {
	const visual = statusVisuals(recovered.status);

	const summary = recovered.errorMessage ? `error: ${firstLine(recovered.errorMessage, 80)}` : recoverSummary(entry);

	const sessionStats = readCompletedSessionStats(recovered.sessionFile);
	const meta = safeMeta(recovered.sessionFile);
	const defs = recovered.agent ? safeDefs(recovered.agent, ctx.cwd) : null;
	const sections = buildSections(defs, meta);
	sections.push(
		completedRuntimeSection({
			status: recovered.status,
			elapsed: recovered.elapsed,
			exitCode: recovered.exitCode,
			sessionFile: recovered.sessionFile,
			stats: sessionStats,
		}),
	);

	return {
		id: recovered.id,
		icon: visual.icon,
		iconColor: visual.color,
		name: recovered.name,
		agent: recovered.agent,
		modelRef: meta?.modelRef,
		status: recovered.status === "completed" ? undefined : visual.label,
		statusColor: recovered.status === "completed" ? undefined : visual.color,
		stats: [
			...(recovered.elapsed != null ? [formatElapsedSeconds(recovered.elapsed)] : []),
			...compactStats(sessionStats),
		],
		activity: summary,
		detailSections: sections,
		canKill: false,
		canResume: true,
		sessionFile: recovered.sessionFile,
	};
}

/** Fold result entries still present in the parent session log into items, skipping everything already listed. */
function appendRecoveredItems(
	items: OverlayItem[],
	ctx: OverlayContext,
	seen: Set<string>,
	runningSessionFiles: ReadonlySet<string>,
): void {
	const sf = ctx.sessionManager.getSessionFile?.();

	if (!sf) return;

	try {
		for (const entry of getEntries(sf)) {
			if (!isJsonObject(entry)) continue;
			const recovered = recoverResultDetails(entry);

			if (!isNewRecoveredResult(recovered, seen, runningSessionFiles)) continue;
			seen.add(recovered.sessionFile);
			items.push(recoveredCompletedItem(entry, recovered, ctx));
		}
	} catch {
		/* ignore */
	}
}

export async function buildCompletedItems(ctx: OverlayContext): Promise<OverlayItem[]> {
	const items: OverlayItem[] = [];
	const seen = new Set<string>();
	const latestCompleted = new Map<string, CompletedSubagentResult>();

	const runningSessionFiles = new Set(
		[...runningSubagents.values()].flatMap((subagent) => (subagent.sessionFile ? [subagent.sessionFile] : [])),
	);

	for (const [id, r] of completedSubagentResults) {
		latestCompleted.set(r.sessionFile ?? id, r);
	}

	for (const [dedupeKey, r] of latestCompleted) {
		seen.add(dedupeKey);
		items.push(completedResultItem(r, ctx));
	}

	appendRecoveredItems(items, ctx, seen, runningSessionFiles);

	return items;
}
