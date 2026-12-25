import type { ExtensionAPI, ExtensionCommandContext, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { getEffectiveAgentDefinitions } from "../agents/definitions.ts";
import { trustedAgentProjectCwd } from "../agents/project-agent-trust.ts";
import { completedSubagentResults, runningSubagents } from "../child-run/state.ts";
import { appendOrchestratorSessionState } from "../orchestrator/orchestrator-state.ts";
import { type OverlayRuntime, SubagentsOverlayController, type SubagentsOverlayResult } from "./index.ts";
import { keysOf } from "../keybindings/extension-keybindings.ts";
import { getOrchestratorGuardMessage } from "../orchestrator/orchestrator-guard.ts";

export { SubagentsOverlayController as SubagentsOverlay } from "./index.ts";

function getFreshSessionOptions(ctx: ExtensionCommandContext, targetMode: boolean, parentSession: string | undefined) {
	const sessionOptions: Parameters<typeof ctx.newSession>[0] = {
		setup: async (sessionManager) => {
			appendOrchestratorSessionState(sessionManager, targetMode);
		},
	};

	if (parentSession) sessionOptions.parentSession = parentSession;

	return sessionOptions;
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
	let activeOverlay: SubagentsOverlayController | null = null;
	let activeOverlayPromise: Promise<SubagentsOverlayResult> | null = null;

	async function open(ctx: ExtensionContext) {
		if (activeOverlay || activeOverlayPromise) return null;

		if (
			!runningSubagents.size &&
			!completedSubagentResults.size &&
			!getEffectiveAgentDefinitions(ctx.cwd, { trustedProjectCwd: trustedAgentProjectCwd(ctx), includeDisabled: true })
				.length &&
			!runtime.orchestrator
		) {
			ctx.ui.notify("No subagents or definitions.", "info");

			return null;
		}

		let overlay: SubagentsOverlayController | null = null;

		const customPromise = ctx.ui.custom<SubagentsOverlayResult>((tui, theme, _keybindings, done) => {
			overlay = new SubagentsOverlayController(
				done,
				ctx,
				{
					fg: (tone, text) => theme.fg(tone, text),
					bg: (color, text) => theme.bg(color, text),
					bold: (text) => theme.bold(text),
				},
				runtime,
				tui,
			);
			activeOverlay = overlay;

			return overlay;
		});

		const trackedPromise = customPromise.finally(() => {
			if (activeOverlay === overlay) activeOverlay = null;

			if (activeOverlayPromise === trackedPromise) activeOverlayPromise = null;
		});

		activeOverlayPromise = trackedPromise;

		return trackedPromise;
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

			const result = await ctx.newSession(getFreshSessionOptions(ctx, targetMode, parentSession));

			if (result.cancelled) return;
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
			handler: async (_ctx) => {
				if (activeOverlay) {
					activeOverlay.close();

					return;
				}

				pi.sendUserMessage("/subagents", { expandPromptTemplates: true });
			},
		});
	}

	pi.on("session_shutdown", async () => {
		const overlay = activeOverlay;
		activeOverlay = null;
		activeOverlayPromise = null;
		overlay?.dispose();
	});
}
