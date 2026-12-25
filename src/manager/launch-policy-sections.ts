import {
	type AgentDefaults,
	getEffectiveAgentDefinitions,
	type ResolvedAgentDefinition,
} from "../agents/definitions.ts";
import { trustedAgentProjectCwd } from "../agents/project-agent-trust.ts";
import { readSubagentLaunchMetadata } from "../session/launch-metadata-reader.ts";
import type { StoredSubagentLaunchMetadata } from "../session/session-files.ts";
import { buildDetailSection, type DetailRow } from "./detail-section.ts";
import type { OverlayContext } from "./overlay-state.ts";

export type AgentDetailDefaults = AgentDefaults & {
	name?: string;
	description?: string;
};

interface LaunchPolicy {
	defs: AgentDetailDefaults | null;
	meta: StoredSubagentLaunchMetadata | undefined;
}

function textOr(value: string | null | undefined, fallback: string) {
	return value?.trim() ? value : fallback;
}

type RecordedSwitch = "autoExit" | "allowModelOverride" | "trustProject" | "inheritAppendSystem";

function recordedSwitch({ defs, meta }: LaunchPolicy, field: RecordedSwitch) {
	return String((meta ? meta[field] : defs?.[field]) ?? false);
}

function recordedValue(
	{ defs, meta }: LaunchPolicy,
	field: "async" | "noSession" | "noContextFiles",
	fallback: boolean,
) {
	return String(meta ? meta[field] : (defs?.[field] ?? fallback));
}

function budgetLine({ defs, meta }: LaunchPolicy) {
	const wallClock = meta?.timeout ?? defs?.timeout;
	const idle = meta?.idleTimeout ?? defs?.idleTimeout;
	const budgets = [wallClock ? `${wallClock}s` : "", idle ? `idle ${idle}s` : ""].filter(Boolean);

	if (budgets.length === 0) return "none";

	return `${budgets.join(" / ")} (${meta?.onTimeout ?? defs?.onTimeout ?? "report"})`;
}

function launchTime({ meta }: LaunchPolicy) {
	if (!meta) return undefined;

	return meta.timestamp ? new Date(meta.timestamp).toLocaleString() : "—";
}

function overridden(meta: StoredSubagentLaunchMetadata | undefined, value: string | undefined) {
	return meta?.modelSource === "launch-override" || meta?.modelSource === "resume-override"
		? textOr(value, "default")
		: undefined;
}

const POLICY_SECTIONS: ReadonlyArray<{ title: string; rows: ReadonlyArray<DetailRow<LaunchPolicy>> }> = [
	{
		title: "Identity",
		rows: [
			{ label: "name", value: ({ defs, meta }) => meta?.name ?? defs?.name ?? "—" },
			{ label: "description", value: ({ defs }) => defs?.description ?? "—" },
			{ label: "agent file", value: ({ defs }) => defs?.path ?? "—" },
		],
	},
	{
		title: "Runtime",
		rows: [
			{ label: "mode", value: ({ defs, meta }) => meta?.mode ?? defs?.mode ?? "interactive" },
			{ label: "session-mode", value: ({ defs, meta }) => meta?.sessionMode ?? defs?.sessionMode ?? "lineage-only" },
			{ label: "async", value: (policy) => recordedValue(policy, "async", true) },
			{ label: "auto-exit", value: (policy) => recordedSwitch(policy, "autoExit") },
			{
				label: "parent-close",
				value: ({ defs, meta }) => meta?.parentClosePolicy ?? defs?.parentClosePolicy ?? "terminate",
			},
			{ label: "no-session", value: (policy) => recordedValue(policy, "noSession", false) },
			{ label: "timeout", value: budgetLine },
			{ label: "launched", value: launchTime },
		],
	},
	{
		title: "Model",
		rows: [
			{
				label: "model",
				value: ({ defs, meta }) => textOr(meta?.definitionModel ?? defs?.model ?? meta?.model, "default"),
			},
			{
				label: "thinking",
				value: ({ defs, meta }) => textOr(meta?.definitionThinking ?? defs?.thinking ?? meta?.thinking, "default"),
			},
			{ label: "resolved", value: ({ meta }) => meta?.modelRef || undefined },
			{ label: "allow-model-override", value: (policy) => recordedSwitch(policy, "allowModelOverride") },
			{ label: "override-model", value: ({ meta }) => overridden(meta, meta?.model) },
			{ label: "override-thinking", value: ({ meta }) => overridden(meta, meta?.thinking) },
		],
	},
	{
		title: "Workspace",
		rows: [
			{ label: "cwd", value: ({ defs, meta }) => meta?.cwd ?? defs?.cwd ?? "parent cwd" },
			{ label: "trust-project", value: (policy) => recordedSwitch(policy, "trustProject") },
			{ label: "flags", value: ({ defs, meta }) => textOr(meta?.flags ?? defs?.flags, "none") },
			{ label: "env", value: ({ defs, meta }) => textOr(meta?.env ?? defs?.env, "none") },
		],
	},
	{
		title: "Capabilities",
		rows: [
			{ label: "tools", value: ({ defs, meta }) => meta?.tools ?? defs?.tools ?? "all" },
			{ label: "deny-tools", value: ({ defs }) => textOr(defs?.denyTools, "none") },
			{ label: "extensions", value: ({ meta }) => (meta?.extensions?.length ? meta.extensions.join(", ") : "all") },
			{ label: "skills", value: ({ defs, meta }) => meta?.skills ?? defs?.skills ?? "all" },
			{ label: "inject-skills", value: ({ defs, meta }) => textOr(meta?.injectSkills ?? defs?.injectSkills, "none") },
			{
				label: "spawning",
				value: ({ defs }) =>
					Array.isArray(defs?.spawning) ? defs.spawning.join(",") : String(defs?.spawning ?? false),
			},
			{ label: "no-context-files", value: (policy) => recordedValue(policy, "noContextFiles", false) },
			{ label: "inherit-append-system", value: (policy) => recordedSwitch(policy, "inheritAppendSystem") },
		],
	},
];

export function buildSections(defs: AgentDetailDefaults | null, meta: StoredSubagentLaunchMetadata | undefined) {
	return POLICY_SECTIONS.map(({ title, rows }) => buildDetailSection(title, rows, { defs, meta }));
}

// WARNING: one malformed agent file fails the whole catalog; the lists of runs still open then, without the definition rows.
function launchableDefinitions(ctx: OverlayContext) {
	try {
		const definitions = getEffectiveAgentDefinitions(ctx.cwd, { trustedProjectCwd: trustedAgentProjectCwd(ctx) });

		return new Map(definitions.map((definition) => [definition.name, definition]));
	} catch {
		return new Map<string, ResolvedAgentDefinition>();
	}
}

export function launchPolicyReader(ctx: OverlayContext) {
	const definitions = launchableDefinitions(ctx);

	return (run: { agent?: string; sessionFile?: string }) => {
		const meta = run.sessionFile ? readSubagentLaunchMetadata(run.sessionFile) : undefined;
		const defs = (run.agent && definitions.get(run.agent)) || null;

		return { modelRef: meta?.modelRef, sections: buildSections(defs, meta) };
	};
}

export type LaunchPolicyReader = ReturnType<typeof launchPolicyReader>;
