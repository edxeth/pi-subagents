import type { ExtensionAPI, ExtensionCommandContext, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { completedSubagentResults, runningSubagents } from "../child-run/state.ts";
import { keysOf } from "../keybindings/extension-keybindings.ts";
import { getOrchestratorGuardMessage } from "../orchestrator/orchestrator-guard.ts";
import { appendOrchestratorSessionState } from "../orchestrator/orchestrator-state.ts";
import { buildAgentItems } from "./agent-items.ts";
import { type OverlayRuntime, SubagentsOverlay, type SubagentsOverlayResult } from "./subagents-overlay.ts";

interface OpenedOverlay {
	overlay?: SubagentsOverlay;
}

function formatFreshSessionError(targetMode: boolean, cause: unknown) {
	return (
		"Could not start a fresh " +
		(targetMode ? "orchestrator" : "normal") +
		" session: " +
		(cause instanceof Error ? cause.message : String(cause))
	);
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

	async function startFreshSession(ctx: ExtensionCommandContext, targetMode: boolean) {
		const controller = runtime.orchestrator;

		if (!controller) {
			ctx.ui.notify("Orchestrator controls are unavailable in this session.", "error");

			return;
		}

		try {
			// WARNING: read the session file before the guard re-check; moving the read after it changes what the guards check.
			const parentSession = ctx.sessionManager.getSessionFile();
			const snapshot = controller.getSnapshot(ctx);

			if (snapshot.blockedReason) {
				ctx.ui.notify(
					getOrchestratorGuardMessage(snapshot) ?? "Wait for the current work to finish or stop it explicitly.",
					"warning",
				);

				return;
			}

			await ctx.newSession({
				parentSession,
				setup: async (sessionManager) => {
					appendOrchestratorSessionState(sessionManager, targetMode);
				},
			});
		} catch (error) {
			ctx.ui.notify(formatFreshSessionError(targetMode, error), "error");
		}
	}

	pi.registerCommand("subagents", {
		description: "Open subagent manager",
		handler: async (_args, ctx) => {
			const result = await open(ctx);

			if (result?.kind === "fresh-session") await startFreshSession(ctx, result.targetMode);
		},
	});

	for (const key of keysOf("agents.list.toggle")) {
		pi.registerShortcut?.(key, {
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
	}

	pi.on("session_shutdown", async () => {
		const overlay = active?.overlay;
		active = undefined;
		overlay?.dispose();
	});
}
