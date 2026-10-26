import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { resolveChildTarget } from "../runtime/message-targets.ts";
import { completedSubagentResults, runningSubagents } from "../runtime/state.ts";
import { registerSubagentMessageTool } from "./subagent-message.ts";
import { subagentMessageRenderers } from "./subagent-message-render.ts";
import { SUBAGENT_MESSAGE_TOOL_NAME, SUBAGENT_TOOL_NAME } from "./tool-names.ts";

/**
 * A parent's half of tree messaging (ticket 03): `subagent_message` to its
 * running direct children. Only a session that can launch subagents gets it,
 * since its only receivers are its children; so `spawning: false`, the timeout
 * wrap-up run, and verifier attempts, which all deny `subagent`, have no tool.
 * `PI_SUBAGENT_DISABLE_MESSAGING=1` and `deny-tools: subagent_message` remove it.
 */
export function registerParentMessaging(
	pi: ExtensionAPI,
	shouldRegister: (name: string) => boolean,
	env: NodeJS.ProcessEnv = process.env,
): void {
	if (env.PI_SUBAGENT_DISABLE_MESSAGING === "1") return;

	if (!shouldRegister(SUBAGENT_MESSAGE_TOOL_NAME) || !shouldRegister(SUBAGENT_TOOL_NAME)) return;
	const name = env.PI_SUBAGENT_NAME;
	const agent = env.PI_SUBAGENT_AGENT ?? "";

	registerSubagentMessageTool(pi, {
		self: name ? `${name} (${agent || "subagent"})` : "root, the top-level session",
		sender: name ? { name, agent: agent || "subagent" } : { name: "root", agent: "" },
		reach: "your running subagents, by name or id",
		resolveAddress: (to) => {
			const target = resolveChildTarget(to, runningSubagents.values(), completedSubagentResults.values());

			return target.child
				? { recipient: { label: target.child.name, sessionFile: target.child.sessionFile } }
				: { refusal: target.refusal };
		},
		renderers: subagentMessageRenderers,
	});
}
