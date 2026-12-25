import { getEffectiveAgentDefinitions, setAgentEnabled } from "../agents/definitions.ts";
import { trustedAgentProjectCwd } from "../agents/project-agent-trust.ts";
import { buildSections } from "./launch-policy-sections.ts";
import type { OverlayContext, OverlayItem } from "./overlay-state.ts";
import { firstLine } from "../text/overlay-rows.ts";

export function buildAgentItems(ctx: Pick<OverlayContext, "cwd" | "isProjectTrusted">) {
	return getEffectiveAgentDefinitions(ctx.cwd, {
		trustedProjectCwd: trustedAgentProjectCwd(ctx),
		includeDisabled: true,
	}).map((d) => {
		const sections = buildSections(d, undefined);

		if (d.body) {
			const bodyLines = d.body
				.split("\n")
				.filter((l: string) => l.trim())
				.map((l: string) => ({ label: "", value: l }));

			sections.push({ title: "Agent Body", fields: bodyLines });
		}

		const enabled = d.enabled !== false;

		return {
			id: d.name,
			icon: enabled ? "◆" : "◇",
			iconColor: enabled ? "accent" : "dim",
			name: d.name,
			stats: [],
			activity: d.description ? firstLine(d.description, 60) : "(no description)",
			detailSections: sections,
			action: { kind: "toggle", enabled, toggle: () => setAgentEnabled(d.path, !enabled) },
		} satisfies OverlayItem;
	});
}
