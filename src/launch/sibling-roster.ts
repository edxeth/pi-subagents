import type { AgentDefaults } from "../agents/definitions.ts";
import { DEFAULT_MESSAGE_RULE, launchedRule, type MemberFacts, ruleMatches } from "../runtime/message-rules.ts";
import { runningSubagents } from "../runtime/state.ts";
import { PI_SUBAGENT_TREE_DIR } from "../runtime/tree-membership.ts";
import { isVerifierRun } from "../runtime/verifier-children.ts";
import { inboxPathForSession } from "../session/inbox.ts";
import { memberIdForInbox } from "../session/tree-directory.ts";
import { SUBAGENT_MESSAGE_TOOL_NAME } from "../tools/tool-names.ts";

/**
 * The roster line of a new child's task (ADR 0006, "Topology and the tool",
 * item 6): the running siblings it may message (name, agent, id), when its
 * rules allow siblings. Both sides decide, as for a message: the new child's
 * `message-to` must match the sibling, and the sibling's launch-time
 * `message-from` must match the new child. Siblings launched later appear in
 * the list a refused unknown address carries.
 */

/** At most this many siblings, like every other member list (ADR 0006: at most 20 entries). */
const ROSTER_LIMIT = 20;

function asSibling(agent: string | undefined): MemberFacts {
	return { self: false, root: false, agent, relations: ["siblings"] };
}

/** "" when there is no line, else the line with the blank line that separates it from the task. */
export function siblingRosterLine(
	agentDefs: AgentDefaults | null,
	agent: string | undefined,
	envVars: Record<string, string>,
	denySet: ReadonlySet<string>,
): string {
	const messageTo = agentDefs?.messageTo ?? DEFAULT_MESSAGE_RULE;

	// Only a child that gets the tool and a tree directory can reach a sibling.
	if (!envVars[PI_SUBAGENT_TREE_DIR] || messageTo === "none" || denySet.has(SUBAGENT_MESSAGE_TOOL_NAME)) return "";

	const reachable = [...runningSubagents.values()].filter(
		(sibling) =>
			!isVerifierRun(sibling) &&
			ruleMatches(messageTo, asSibling(sibling.agent)) &&
			ruleMatches(launchedRule(sibling.launchMetadata?.messageFrom), asSibling(agent)),
	);

	if (reachable.length === 0) return "";

	const entries = reachable
		.slice(0, ROSTER_LIMIT)
		.map(
			(sibling) =>
				`${sibling.name} (${sibling.agent ?? "subagent"}, id ${memberIdForInbox(inboxPathForSession(sibling.sessionFile))})`,
		);

	return `\n\nRunning siblings you may message with subagent_message: ${entries.join(", ")}.`;
}
