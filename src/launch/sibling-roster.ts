import type { AgentDefaults } from "../agents/definitions.ts";
import { DEFAULT_MESSAGE_RULE, launchedRule, type MemberFacts, ruleMatches } from "../messaging/message-rules.ts";
import { runningSubagents } from "../child-run/state.ts";
import { PI_SUBAGENT_TREE_DIR } from "../messaging/tree/tree-membership.ts";
import { isVerifierRun } from "../vf/verifier-children.ts";
import { inboxPathForSession } from "../messaging/inbox.ts";
import { memberIdForInbox } from "../messaging/tree/tree-directory.ts";
import { SUBAGENT_MESSAGE_TOOL_NAME } from "../tools/tool-names.ts";

const ROSTER_LIMIT = 20;

function asSibling(agent: string | undefined) {
	return { self: false, root: false, agent, relations: ["siblings"] } satisfies MemberFacts;
}

export function siblingRosterLine(
	agentDefs: AgentDefaults | null,
	agent: string | undefined,
	envVars: Record<string, string>,
	denySet: ReadonlySet<string>,
) {
	const messageTo = agentDefs?.messageTo ?? DEFAULT_MESSAGE_RULE;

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
