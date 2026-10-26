import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { childFacts, launchedRule, parentFacts, readOwnMessageRules } from "../runtime/message-rules.ts";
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
 * `PI_SUBAGENT_DISABLE_MESSAGING=1`, `deny-tools: subagent_message` and
 * `message-to: none` remove it.
 */
export function registerParentMessaging(
	pi: ExtensionAPI,
	shouldRegister: (name: string) => boolean,
	env: NodeJS.ProcessEnv = process.env,
): void {
	if (env.PI_SUBAGENT_DISABLE_MESSAGING === "1") return;

	if (!shouldRegister(SUBAGENT_MESSAGE_TOOL_NAME) || !shouldRegister(SUBAGENT_TOOL_NAME)) return;
	const { messageTo } = readOwnMessageRules(env);

	if (messageTo === "none") return;
	const name = env.PI_SUBAGENT_NAME;
	const agent = env.PI_SUBAGENT_AGENT ?? "";
	// How each child sees this session: its parent, the top-level session when this one was not launched as a subagent.
	const asParent = parentFacts({ root: !env.PI_SUBAGENT_SESSION, agent: agent || undefined });

	registerSubagentMessageTool(pi, {
		self: name ? `${name} (${agent || "subagent"})` : "root, the top-level session",
		sender: name ? { name, agent: agent || "subagent" } : { name: "root", agent: "" },
		messageTo,
		resolveAddress: (to) => {
			const target = resolveChildTarget(to, runningSubagents.values(), completedSubagentResults.values());

			if (!target.child) return { refusal: target.refusal };

			return {
				recipient: { label: target.child.name, sessionFile: target.child.sessionFile },
				rules: {
					messageFrom: launchedRule(target.child.launchMetadata?.messageFrom),
					receiver: childFacts(target.child.agent),
					sender: asParent,
				},
			};
		},
		renderers: subagentMessageRenderers,
	});
}
