import type { AgentToolResult, ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { isSetTabTitleToolEnabled } from "../agents/titles.ts";
import { isHostedTerminalChild, type TerminalOutput, writeHostedTerminalTitle } from "./hosted-terminal-status.ts";
import { lazyTypeboxSchemas } from "./optional-dependency.ts";
import { SET_TAB_TITLE_TOOL_NAME, SUBAGENT_TOOL_EXPOSURE } from "./tool-names.ts";

// The typebox surface is resolved through the optional loader, never a static
// import, and mux is imported lazily inside execute: this module is part of the
// child extension graph, which must still register tools when typebox cannot be
// resolved. Runtime state is deliberately not imported at all — under the
// default Jiti child loader a lazy state import would initialize a second state
// instance whose reload teardown aborts the live module controller and resets
// the widget manager mid-run.
const SET_TAB_TITLE_DESCRIPTION =
	"Update the current tab/window and workspace/session title. Use to show progress during multi-phase workflows (e.g. setup, executing todos, reviewing). Keep titles short and informative.";

const titleSchemas = lazyTypeboxSchemas((Type) => ({
	params: Type.Object({
		title: Type.String({
			description: "New tab title (also applied to workspace/session when supported)",
		}),
	}),
}));

function buildSetTabTitleParams() {
	return (
		titleSchemas()?.schemas.params ?? {
			type: "object",
			properties: {
				title: { type: "string", description: "New tab title (also applied to workspace/session when supported)" },
			},
			required: ["title"],
			additionalProperties: false,
		}
	);
}

function isSetTabTitleParams(params: unknown): params is { title: string } {
	const typebox = titleSchemas();

	if (typebox) return typebox.Value.Check(typebox.schemas.params, params);

	// Plain-JSON fallback for the same single-string-field shape.
	return params instanceof Object && "title" in params && String(params.title) === params.title;
}

/**
 * Whether the optional set_tab_title tool should be registered for the given
 * denied-tool set. Gated on the PI_SUBAGENT_ENABLE_SET_TAB_TITLE opt-in and on
 * the tool not being denied. Shared by the parent extension and the mandatory
 * child extension so the child-side protocol tool contract actually holds even
 * under `extensions: none`.
 */
export function shouldRegisterSetTabTitleTool(deniedTools: ReadonlySet<string>): boolean {
	return isSetTabTitleToolEnabled() && !deniedTools.has(SET_TAB_TITLE_TOOL_NAME);
}

/**
 * Register the optional set_tab_title tool. Self-contained: it reads the
 * opt-in env var, checks the live mux backend, and renames the current tab
 * and workspace. Safe to call from both parent and child (mandatory)
 * extension entry points.
 */
/** `output`: where a hosted print-mode child writes its own terminal title (its standard output). */
export function registerSetTabTitleTool(pi: ExtensionAPI, output: TerminalOutput = process.stdout): void {
	if (!isSetTabTitleToolEnabled()) return;
	pi.registerTool({
		name: SET_TAB_TITLE_TOOL_NAME,
		label: "Set Tab Title",
		exposure: SUBAGENT_TOOL_EXPOSURE,
		description: SET_TAB_TITLE_DESCRIPTION,
		promptSnippet: SET_TAB_TITLE_DESCRIPTION,
		parameters: buildSetTabTitleParams(),
		execute: async (_toolCallId, params, _signal, _onUpdate, ctx): Promise<AgentToolResult> => {
			// Pi validates against the registered schema; the plain-JSON fallback
			// path delivers untyped params, so narrow before use.
			if (!isSetTabTitleParams(params)) throw new Error("set_tab_title requires a string title.");

			// Lazy dependency boundary: mux.ts pulls Typebox through its own import
			// graph, so it must not load before the optional-loader fallback has
			// registered this tool. Nothing here may touch runtime state (see the
			// module comment above).
			const { isMuxAvailable, muxSetupHint, renameCurrentTab, renameWorkspace, titlesOwnTerminal } =
				await import("../mux.ts");

			if (!isMuxAvailable()) {
				return {
					content: [
						{
							type: "text" as const,
							text: `Terminal multiplexer not available. ${muxSetupHint()}`,
						},
					],
					details: { error: "mux not available" },
				};
			}

			try {
				if (titlesOwnTerminal()) {
					// Print mode has no UI to set it: a hosted background child writes to its terminal itself.
					if (ctx.hasUI) ctx.ui.setTitle(params.title);
					else if (isHostedTerminalChild(ctx.mode, output)) writeHostedTerminalTitle(params.title, output);
				} else {
					renameCurrentTab(params.title);
					renameWorkspace(params.title);
				}

				return {
					content: [{ type: "text" as const, text: `Title set to: ${params.title}` }],
					details: { title: params.title },
				};
			} catch (err: unknown) {
				const errorMessage = err instanceof Error ? err.message : String(err);

				return {
					content: [
						{
							type: "text" as const,
							text: `Failed to set title: ${errorMessage}`,
						},
					],
					details: { error: errorMessage },
				};
			}
		},
	});
}
