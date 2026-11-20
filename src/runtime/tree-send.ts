import type { MessageRule } from "../agents/message-rule-syntax.ts";
import type { MessageKind } from "../session/inbox.ts";
import type { MessageAddress } from "./message-family.ts";
import { ruleMatches } from "./message-rules.ts";
import { resolveTreeAddress } from "./tree-addressing.ts";
import { loadTreeMembers, type TreeSources } from "./tree-members.ts";
import { memberFactsIn, treePath, type TreeMember } from "./tree-view.ts";

export interface TreeSendInput {
	sources: TreeSources;
	messageTo: MessageRule;
	lastNamed: ReadonlyMap<string, string>;
}

function shownId(member: TreeMember) {
	return member.aliases[0] ?? member.id;
}

function verifierRefusal(member: TreeMember) {
	return `Refused: ${member.name} (${shownId(member)}) is part of an llm-as-a-verifier run; its attempts stay independent and take no messages.`;
}

function stoppedRefusal(member: TreeMember) {
	if (member.root) return "Refused: the top-level session (root) is not running, so no message reaches it.";
	const ended = `Refused: ${member.name} (${shownId(member)}) has ended, so no message reaches it.`;

	if (!member.sessionFile) {
		return `${ended} It ran with no-session and kept no session file, so it cannot be resumed; launch a new subagent and put the message in its task.`;
	}

	return `${ended} Use subagent_resume with sessionFile ${member.sessionFile} and put the message in its task.`;
}

export function resolveTreeRecipient(input: TreeSendInput, to: string, kind: MessageKind) {
	const members = loadTreeMembers(input.sources);
	const self = members.find((member) => member.inbox === input.sources.self.inbox) ?? input.sources.self;
	const toward = (member: TreeMember) => memberFactsIn(members, self, member);
	const back = (member: TreeMember) => memberFactsIn(members, member, self);

	const reachable = (member: TreeMember) =>
		ruleMatches(input.messageTo, toward(member)) &&
		(member.messageFrom === undefined || ruleMatches(member.messageFrom, back(member)));

	const resolved = resolveTreeAddress({ members, self, lastNamed: input.lastNamed, reachable }, to);

	if (resolved.refusal !== undefined) {
		const unresolved: MessageAddress = { refusal: resolved.refusal };

		return unresolved;
	}

	const { member } = resolved;

	if (member.verifier) {
		const verifier: MessageAddress = { refusal: verifierRefusal(member) };

		return verifier;
	}

	const isParent = member.inbox === self.parentInbox;

	if (!member.running && !(isParent && kind === "question")) {
		const stopped: MessageAddress = { refusal: stoppedRefusal(member) };

		return stopped;
	}

	const address: MessageAddress = {
		recipient: { label: isParent ? "parent" : member.name, inbox: member.inbox },
		relation: isParent ? "parent" : member.parentInbox === self.inbox ? "child" : "other",
		rules: { messageFrom: member.messageFrom, receiver: toward(member), sender: back(member) },
		member: {
			id: member.id,
			name: member.name,
			agent: member.agent,
			byName: resolved.byName,
			path: treePath(members, member),
		},
	};

	return address;
}
