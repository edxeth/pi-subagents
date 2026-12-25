import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { completedSubagentResults, runningSubagents } from "../child-run/state.ts";
import { registerActionShortcuts } from "../keybindings/extension-keybindings.ts";
import { startFreshSession } from "../orchestrator/fresh-session.ts";
import { buildAgentItems } from "./agent-items.ts";
import { type OverlayRuntime, SubagentsOverlay, type SubagentsOverlayResult } from "./subagents-overlay.ts";

interface OpenedOverlay {
	overlay?: SubagentsOverlay;
}

export function registerSubagentsView(pi: ExtensionAPI, runtime: OverlayRuntime) {
	let active: OpenedOverlay | undefined;

	async function open(ctx: ExtensionContext) {
		if (active) return null;

		if (
			!runningSubagents.size &&
			!completedSubagentResults.size &&
			!buildAgentItems(ctx).length &&
			!runtime.orchestrator
		) {
			ctx.ui.notify("No subagents or definitions.", "info");

			return null;
		}

		const opened: OpenedOverlay = {};
		active = opened;

		try {
			return await ctx.ui.custom<SubagentsOverlayResult>((tui, theme, _keybindings, done) => {
				opened.overlay = new SubagentsOverlay(done, ctx, theme, runtime, tui);

				return opened.overlay;
			});
		} finally {
			if (active === opened) active = undefined;
		}
	}

	pi.registerCommand("subagents", {
		description: "Open subagent manager",
		handler: async (_args, ctx) => {
			const result = await open(ctx);

			if (result && runtime.orchestrator) await startFreshSession(runtime.orchestrator, ctx, result.targetMode);
		},
	});

	registerActionShortcuts(pi, "agents.list.toggle", {
		description: "Toggle subagent manager",
		// WARNING: Pi gives newSession, which a fresh orchestrator session needs, only to a command, so the key opens the overlay through /subagents.
		handler: async () => {
			if (active?.overlay) {
				active.overlay.dispose();

				return;
			}

			pi.sendUserMessage("/subagents", { expandPromptTemplates: true });
		},
	});

	pi.on("session_shutdown", async () => {
		const overlay = active?.overlay;
		active = undefined;
		overlay?.dispose();
	});
}
