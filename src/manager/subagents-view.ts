import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { completedSubagentResults, runningSubagents, widgetManager } from "../child-run/state.ts";
import { isStopping } from "../child-run/stop-running.ts";
import { registerActionShortcuts } from "../keybindings/extension-keybindings.ts";
import type { RunningSubagent } from "../types.ts";
import { startFreshSession } from "../orchestrator/fresh-session.ts";
import { buildAgentItems } from "./agent-items.ts";
import { type OverlayRuntime, SubagentsOverlay, type SubagentsOverlayResult } from "./subagents-overlay.ts";

interface OpenedOverlay {
	overlay?: SubagentsOverlay;
}

export function registerSubagentsView(pi: ExtensionAPI, runtime: OverlayRuntime) {
	let active: OpenedOverlay | undefined;

	async function open(ctx: ExtensionContext, stopOnly?: RunningSubagent) {
		if (active) {
			if (stopOnly) ctx.ui.notify("Close /subagents, or stop the agent there with k.", "info");

			return null;
		}

		if (stopOnly && (runningSubagents.get(stopOnly.id) !== stopOnly || isStopping(stopOnly))) {
			ctx.ui.notify(`${stopOnly.name} already ended or is stopping.`, "info");

			return null;
		}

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

				if (stopOnly) opened.overlay.openOnlyStop(stopOnly.id);

				return opened.overlay;
			});
		} finally {
			if (active === opened) active = undefined;
		}
	}

	widgetManager.openStopWith((ctx, agent) => void open(ctx, agent));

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
