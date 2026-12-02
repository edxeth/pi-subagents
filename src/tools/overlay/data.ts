import { type AgentDefaults, loadAgentDefaults } from "../../agents/definitions.ts";
import { trustedAgentProjectCwd } from "../../agents/project-agent-trust.ts";
import { formatElapsed, formatElapsedSince } from "../../runtime/elapsed-format.ts";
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
import { compactCount, firstLine } from "./render-helpers.ts";
import type { DetailSection, OverlayContext, OverlayItem, ThemeTone } from "./render-types.ts";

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

function none(value?: string | null) {
	return value && value.trim() ? value : "none";
}

function inherited(value?: string | null) {
	return value && value.trim() ? value : "default";
}

function firstDefined<T>(...values: readonly (T | null | undefined)[]) {
	for (const value of values) {
		if (value !== null && value !== undefined) return value;
	}

	return undefined;
}

function managedOrDefinitionBool(
	meta: StoredSubagentLaunchMetadata | undefined,
	managed: boolean | undefined,
	definition: boolean | undefined,
) {
	return String(meta ? (managed ?? false) : (definition ?? false));
}

function managedBool(
	meta: StoredSubagentLaunchMetadata | undefined,
	managed: boolean | undefined,
	definition: boolean | undefined,
	fallback: boolean,
) {
	return String(meta ? managed : (definition ?? fallback));
}

function formatBudgetLine(defs: AgentDetailDefaults | null, meta: StoredSubagentLaunchMetadata | undefined) {
	const metaFields: Partial<StoredSubagentLaunchMetadata> = meta ?? {};
	const defFields: Partial<AgentDetailDefaults> = defs ?? {};
	const wallClock = firstDefined(metaFields.timeout, defFields.timeout);
	const idle = firstDefined(metaFields.idleTimeout, defFields.idleTimeout);
	const budgets = [wallClock ? `${wallClock}s` : "", idle ? `idle ${idle}s` : ""].filter(Boolean);

	if (budgets.length === 0) return "none";

	const onTimeout = firstDefined(metaFields.onTimeout, defFields.onTimeout, "report");

	return `${budgets.join(" / ")} (${onTimeout})`;
}

function assembleSections(fields: Array<{ label: string; value: string }>) {
	return SECTION_FIELDS.flatMap((section) => {
		const sectionFields = section.fields.flatMap((label) => {
			const field = fields.find((candidate) => candidate.label === label);

			return field ? [field] : [];
		});

		return sectionFields.length > 0 ? [{ title: section.title, fields: sectionFields }] : [];
	});
}

type DetailFieldValue = (
	defs: AgentDetailDefaults | null,
	meta: StoredSubagentLaunchMetadata | undefined,
) => string | undefined;

function isModelOverrideSource(meta: StoredSubagentLaunchMetadata | undefined) {
	return meta?.modelSource === "launch-override" || meta?.modelSource === "resume-override";
}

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

function resolveDetailFields(defs: AgentDetailDefaults | null, meta: StoredSubagentLaunchMetadata | undefined) {
	const fields: Array<{ label: string; value: string }> = [];

	for (const source of DETAIL_FIELD_SOURCES) {
		const value = source.value(defs, meta);

		if (value !== undefined) fields.push({ label: source.label, value });
	}

	return fields;
}

export function buildSections(defs: AgentDetailDefaults | null, meta?: StoredSubagentLaunchMetadata) {
	return assembleSections(resolveDetailFields(defs, meta));
}

type RuntimeFieldValue = (running: RunningSubagent) => string | undefined;

function runtimeContextValue(running: RunningSubagent) {
	const ctxUsed = running.contextTokens ?? 0;
	const ctxW = running.modelContextWindow;

	if (ctxUsed > 0 && ctxW) return `${compactCount(ctxUsed)}/${compactCount(ctxW)}`;

	return running.contextLabel || undefined;
}

function runtimeTokensValue(running: RunningSubagent) {
	const ctxUsed = running.contextTokens ?? 0;

	return ctxUsed > 0 && !running.modelContextWindow && !running.contextLabel ? compactCount(ctxUsed) : undefined;
}

const RUNTIME_FIELD_SOURCES: Array<{ label: string; value: RuntimeFieldValue }> = [
	{
		label: "elapsed",
		value: (running) => (running.startTime ? formatElapsedSince(running.startTime, Date.now()) : undefined),
	},
	{ label: "messages", value: (running) => (running.messageCount != null ? `${running.messageCount}` : undefined) },
	{ label: "tool uses", value: (running) => (running.toolUses != null ? `${running.toolUses}` : undefined) },
	{ label: "context", value: runtimeContextValue },
	{ label: "tokens", value: runtimeTokensValue },
	{ label: "activity", value: (running) => running.activity || undefined },
	{ label: "session", value: (running) => running.sessionFile || undefined },
	{ label: "pane", value: (running) => running.surface || undefined },
	{ label: "PID", value: (running) => (running.childProcess?.pid ? `${running.childProcess.pid}` : undefined) },
];

export function buildRuntimeSection(running: RunningSubagent) {
	const fields: Array<{ label: string; value: string }> = [];

	for (const source of RUNTIME_FIELD_SOURCES) {
		const value = source.value(running);

		if (value !== undefined) fields.push({ label: source.label, value });
	}

	return { title: "Runtime", fields } satisfies DetailSection;
}

function safeMeta(f: string) {
	try {
		return readSubagentLaunchMetadata(f);
	} catch {
		return undefined;
	}
}

function safeDefs(a: string, ctx: OverlayContext) {
	try {
		return loadAgentDefaults(a, undefined, ctx.cwd, (_h, b) => b, trustedAgentProjectCwd(ctx));
	} catch {
		return null;
	}
}

interface StatusVisual {
	icon: string;
	color: ThemeTone;
	label: string;
}

function statusVisuals(status: "completed" | "cancelled" | "failed") {
	if (status === "completed") return { icon: "✓", color: "success", label: "completed" } satisfies StatusVisual;

	if (status === "cancelled") return { icon: "⚡", color: "warning", label: "cancelled" } satisfies StatusVisual;

	return { icon: "✕", color: "error", label: "failed" } satisfies StatusVisual;
}

function runningUsageStats(a: RunningSubagent, now: number) {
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

	stats.push(formatElapsedSince(a.startTime, now));

	return stats;
}

function activityElapsed(a: RunningSubagent, now: number) {
	return a.activity === undefined || a.activityStartedAt === undefined
		? undefined
		: formatElapsedSince(a.activityStartedAt, now);
}

function runningListItem(a: RunningSubagent, ctx: OverlayContext) {
	const now = Date.now();
	const meta = safeMeta(a.sessionFile);
	const defs = a.agent ? safeDefs(a.agent, ctx) : null;
	const sections = buildSections(defs, meta);
	sections.push(buildRuntimeSection(a));

	return {
		id: a.id,
		icon: "●",
		iconColor: "accent",
		name: a.name,
		agent: a.agent,
		modelRef: a.modelRef ?? meta?.modelRef,
		stats: runningUsageStats(a, now),
		activity: a.activity ?? a.taskPreview ?? "starting…",
		activityElapsed: activityElapsed(a, now),
		detailSections: sections,
		canKill: true,
		canResume: false,
		sessionFile: a.sessionFile,
		onKill: async () => {
			await stopRunningSubagent(a, { operator: true });
			ctx.ui.notify(`Stopped ${a.name}`, "info");
		},
	} satisfies OverlayItem;
}

export function buildRunningItems(ctx: OverlayContext) {
	const items: OverlayItem[] = [];

	for (const a of runningSubagents.values()) {
		items.push(runningListItem(a, ctx));
	}

	return items;
}

function completedResultItem(r: CompletedSubagentResult, ctx: OverlayContext) {
	const visual = statusVisuals(r.status);

	const summary = r.errorMessage
		? `error: ${firstLine(r.errorMessage, 40)}`
		: r.summary
			? firstLine(r.summary, 40)
			: `exit ${r.exitCode}`;

	const sessionStats = readCompletedSessionStats(r.sessionFile);
	const meta = r.sessionFile ? safeMeta(r.sessionFile) : undefined;
	const defs = r.agent ? safeDefs(r.agent, ctx) : null;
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
		stats: [formatElapsed(r.elapsed), ...compactStats(sessionStats, r.outputTokens)],
		activity: summary,
		detailSections: sections,
		canKill: false,
		canResume: true,
		sessionFile: r.sessionFile,
	} satisfies OverlayItem;
}

function isNewRecoveredResult(
	recovered: RecoveredResultDetails | undefined,
	seen: ReadonlySet<string>,
	runningSessionFiles: ReadonlySet<string>,
): recovered is RecoveredResultDetails & { sessionFile: string } {
	return (
		!!recovered?.sessionFile && !seen.has(recovered.sessionFile) && !runningSessionFiles.has(recovered.sessionFile)
	);
}

function recoveredCompletedItem(
	entry: JsonObject,
	recovered: RecoveredResultDetails & { sessionFile: string },
	ctx: OverlayContext,
) {
	const visual = statusVisuals(recovered.status);

	const summary = recovered.errorMessage ? `error: ${firstLine(recovered.errorMessage, 80)}` : recoverSummary(entry);

	const sessionStats = readCompletedSessionStats(recovered.sessionFile);
	const meta = safeMeta(recovered.sessionFile);
	const defs = recovered.agent ? safeDefs(recovered.agent, ctx) : null;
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
		stats: [...(recovered.elapsed != null ? [formatElapsed(recovered.elapsed)] : []), ...compactStats(sessionStats)],
		activity: summary,
		detailSections: sections,
		canKill: false,
		canResume: true,
		sessionFile: recovered.sessionFile,
	} satisfies OverlayItem;
}

function appendRecoveredItems(
	items: OverlayItem[],
	ctx: OverlayContext,
	seen: Set<string>,
	runningSessionFiles: ReadonlySet<string>,
) {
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
	} catch {}
}

export async function buildCompletedItems(ctx: OverlayContext) {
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
