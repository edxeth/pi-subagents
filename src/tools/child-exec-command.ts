import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { installKeybindings } from "../runtime/extension-keybindings.ts";
import { registerBackgroundCommandTool } from "./background-command.ts";
import { registerBackgroundExitRenderer } from "./background-exit-render.ts";
import type { SessionBash } from "./session-bash.ts";
import { EXEC_COMMAND_TOOL_NAME } from "./tool-names.ts";

// WARNING: exec_command for a child that opted in without loading pi-subagents' spawning tools; its job lifecycle and bash come from child-job-lifecycle.ts, installed first.
export default function installChildExecCommand(pi: ExtensionAPI, sessionBash: SessionBash) {
	installKeybindings(pi);
	registerBackgroundCommandTool(pi, (name) => name === EXEC_COMMAND_TOOL_NAME, sessionBash);
	registerBackgroundExitRenderer(pi);
}
