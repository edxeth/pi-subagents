import type { ExtensionAPI, ExtensionCommandContext, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { getEffectiveAgentDefinitions } from "../agents/definitions.ts";
import { completedSubagentResults, runningSubagents } from "../runtime/state.ts";
import { appendOrchestratorSessionState } from "../session/orchestrator-state.ts";
import { type OverlayRuntime, SubagentsOverlayController, type SubagentsOverlayResult } from "./overlay/index.ts";
import { getOrchestratorGuardMessage } from "./overlay/orchestrator-view.ts";

export { SubagentsOverlayController as SubagentsOverlay } from "./overlay/index.ts";

/**
 * Session options for a fresh orchestrator/normal session: seed the
 * orchestrator state entry and keep the parent link when the current session
 * can be recorded as its parent. `parentSession` is read by the caller before
 * the guard re-check, so the options must carry it in.
 */
function getFreshSessionOptions(
	ctx: ExtensionCommandContext,
	targetMode: boolean,
	parentSession: string | undefined,
): Parameters<typeof ctx.newSession>[0] {
	const sessionOptions: Parameters<typeof ctx.newSession>[0] = {
		setup: async (sessionManager) => {
			appendOrchestratorSessionState(sessionManager, targetMode);
		},
	};

	if (parentSession) sessionOptions.parentSession = parentSession;

	return sessionOptions;
}

function formatFreshSessionError(targetMode: boolean, cause: unknown): string {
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

	async function open(ctx: ExtensionContext): Promise<SubagentsOverlayResult> {
		if (activeOverlay || activeOverlayPromise) return null;

		if (
			!runningSubagents.size &&
			!completedSubagentResults.size &&
			!getEffectiveAgentDefinitions(undefined, { includeDisabled: true }).length &&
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

	async function startFreshSession(ctx: ExtensionCommandContext, targetMode: boolean): Promise<void> {
		const controller = runtime.orchestrator;

		if (!controller) {
			ctx.ui.notify("Orchestrator controls are unavailable in this session.", "error");

			return;
		}

		try {
			// Read the session file before the guard re-check: mounted guards
			// re-check the parent and child state at this exact point, and the
			// session link must not move that read after the check.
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

	pi.registerShortcut?.("alt+s", {
		description: "Toggle subagent manager",
		handler: async (_ctx) => {
			if (activeOverlay) {
				activeOverlay.close();

				return;
			}

			pi.sendUserMessage("/subagents", { expandPromptTemplates: true });
		},
	});

	pi.on("session_shutdown", async () => {
		const overlay = activeOverlay;
		activeOverlay = null;
		activeOverlayPromise = null;
		overlay?.dispose();
	});
}
