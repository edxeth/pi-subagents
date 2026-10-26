import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { type MessageAddress, messageFamily } from "../runtime/message-family.ts";
import { installMessageReceiver } from "../runtime/message-receiver.ts";
import { inboxPathForSession } from "../session/inbox.ts";
import { isVerifierAttemptSession } from "../session/verifier-attempt-marker.ts";
import { registerSubagentMessageTool } from "./subagent-message.ts";
import { PI_SUBAGENT_TIMEOUT_WRAP_UP } from "./timeout-reminders.ts";
import { SUBAGENT_MESSAGE_TOOL_NAME, SUBAGENT_TOOL_NAME } from "./tool-names.ts";

/**
 * A subagent's half of tree messaging (ADR 0006; tickets 03 and 04), in the
 * child extension graph: the receiver of its own inbox, and `subagent_message`
 * to its parent (`to: "parent"`, the inbox in `PI_SUBAGENT_PARENT_INBOX`)
 * and, when it can spawn, to its own running children, which the main
 * extension in the same process publishes (`message-family.ts`).
 *
 * The tool is not registered with `PI_SUBAGENT_DISABLE_MESSAGING=1` (which
 * also removes the receiver), when `deny-tools` removes it, in an
 * `llm-as-a-verifier` attempt, in the timeout wrap-up run, or when the child
 * can reach nobody. No renderers: they need pi-tui, which this graph never loads.
 */

/** The address of the sender's parent; ADR 0006 names it `parent`. */
const PARENT_ADDRESS = "parent";

function resolveAddress(to: string, parentInbox: string | undefined, spawns: boolean): MessageAddress {
	const address = to.trim();

	if (address.toLowerCase() === PARENT_ADDRESS && parentInbox) {
		return { recipient: { label: PARENT_ADDRESS, inbox: parentInbox }, relation: "parent" };
	}

	const family = spawns ? messageFamily() : undefined;

	if (family) return family.resolveChild(address);
	const reach = parentInbox ? PARENT_ADDRESS : "nobody";

	return { refusal: `Refused: "${address}" is not a member you can reach. You can reach: ${reach}.` };
}

function describeReach(parentInbox: string | undefined, spawns: boolean): string {
	const parts = [
		...(parentInbox ? [`your parent (to: "${PARENT_ADDRESS}")`] : []),
		...(spawns ? ["your running subagents, by name or id"] : []),
	];

	return parts.join(", and ");
}

export function installChildMessaging(pi: ExtensionAPI, env: NodeJS.ProcessEnv, deniedTools: readonly string[]): void {
	installMessageReceiver(pi, env);
	const sessionFile = env.PI_SUBAGENT_SESSION;

	if (env.PI_SUBAGENT_DISABLE_MESSAGING === "1" || !sessionFile || isVerifierAttemptSession(sessionFile)) return;

	// ADR 0006, item 7: the wrap-up run only reports.
	if (env[PI_SUBAGENT_TIMEOUT_WRAP_UP] === "1" || deniedTools.includes(SUBAGENT_MESSAGE_TOOL_NAME)) return;
	// The launch, resume and wrap-up set it; empty only when the launching parent named no inbox.
	const parentInbox = env.PI_SUBAGENT_PARENT_INBOX || undefined;
	// A child that may not spawn has the spawning tools denied (`applySpawnEnvVars` in src/launch/prep.ts).
	const spawns = !deniedTools.includes(SUBAGENT_TOOL_NAME);

	if (!parentInbox && !spawns) return;
	const name = env.PI_SUBAGENT_NAME || "subagent";
	const agent = env.PI_SUBAGENT_AGENT || "subagent";
	const ownInbox = inboxPathForSession(sessionFile);

	registerSubagentMessageTool(pi, {
		self: `${name} (${agent})`,
		sender: { name, agent },
		ownInbox: () => ownInbox,
		reach: describeReach(parentInbox, spawns),
		resolveAddress: (to) => resolveAddress(to, parentInbox, spawns),
	});
}
