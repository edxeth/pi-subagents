import type { MessageRule } from "../agents/message-rule-syntax.ts";
import type { MessageAddress } from "./message-family.ts";
import { ruleMatches } from "./message-rules.ts";
import { resolveTreeAddress } from "./tree-addressing.ts";
import { loadTreeMembers, type TreeSources } from "./tree-members.ts";
import { memberFactsIn, type TreeMember } from "./tree-view.ts";

/**
 * Where a sender's `subagent_message` goes (ADR 0006; ticket 12): resolve
 * `to` in the sender's view of its tree, then refuse a verifier run or a
 * member that is not running, and hand the tool the receiver's inbox and the
 * facts both sides' rules need. The same view feeds the bounded list of
 * reachable members, filtered by the sender's `message-to` and each
 * receiver's `message-from`.
 *
 * A letter to the sender's own parent is written whatever the parent's
 * state: a parent that is not running reads it when it resumes, and a child's
 * question to its parent takes its own path (ADR 0006, "Questions").
 *
 * Typebox-free: the child extension graph sends too.
 */

export interface TreeSendInput {
	sources: TreeSources;
	/** The sender's own `message-to` rule. */
	messageTo: MessageRule;
	/** Name or path → member id this sender last messaged under it. */
	lastNamed: ReadonlyMap<string, string>;
}

function shownId(member: TreeMember): string {
	return member.aliases[0] ?? member.id;
}

function verifierRefusal(member: TreeMember): string {
	return `Refused: ${member.name} (${shownId(member)}) is part of an llm-as-a-verifier run; its attempts stay independent and take no messages.`;
}

/** ADR 0006, "Delivery by receiver state", Exited: refused, with `subagent_resume` guidance where a resume can help. */
function stoppedRefusal(member: TreeMember): string {
	if (member.root) return "Refused: the top-level session (root) is not running, so no message reaches it.";
	const ended = `Refused: ${member.name} (${shownId(member)}) has ended, so no message reaches it.`;

	if (!member.sessionFile) {
		return `${ended} It ran with no-session and kept no session file, so it cannot be resumed; launch a new subagent and put the message in its task.`;
	}

	return `${ended} Use subagent_resume with sessionFile ${member.sessionFile} and put the message in its task.`;
}

export function resolveTreeRecipient(input: TreeSendInput, to: string): MessageAddress {
	const members = loadTreeMembers(input.sources);
	const self = members.find((member) => member.inbox === input.sources.self.inbox) ?? input.sources.self;
	const toward = (member: TreeMember) => memberFactsIn(members, self, member);
	const back = (member: TreeMember) => memberFactsIn(members, member, self);

	const reachable = (member: TreeMember) =>
		ruleMatches(input.messageTo, toward(member)) &&
		(member.messageFrom === undefined || ruleMatches(member.messageFrom, back(member)));

	const resolved = resolveTreeAddress({ members, self, lastNamed: input.lastNamed, reachable }, to);

	if (resolved.refusal !== undefined) return { refusal: resolved.refusal };
	const { member } = resolved;

	if (member.verifier) return { refusal: verifierRefusal(member) };
	const isParent = member.inbox === self.parentInbox;

	if (!isParent && !member.running) return { refusal: stoppedRefusal(member) };

	return {
		recipient: { label: isParent ? "parent" : member.name, inbox: member.inbox },
		relation: isParent ? "parent" : member.parentInbox === self.inbox ? "child" : "other",
		rules: { messageFrom: member.messageFrom, receiver: toward(member), sender: back(member) },
		member: { id: member.id, name: member.name, byName: resolved.byName },
	};
}
