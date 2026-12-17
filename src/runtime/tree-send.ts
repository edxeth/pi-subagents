import type { MessageRule } from "../agents/message-rule-syntax.ts";
import type { MessageKind } from "../session/inbox.ts";
import type { MessageAddress } from "./message-family.ts";
import { ruleMatches } from "./message-rules.ts";
import { groupHint, otherGroupSpellings, parseGroupAddress } from "./group-address.ts";
import {
	groupCollisionRefusal,
	membersNamedBy,
	reachableList,
	reachableMembers,
	resolveTreeAddress,
	type TreeAddressing,
} from "./tree-addressing.ts";
import { loadTreeMembers, type TreeSources } from "./tree-members.ts";
import { memberFactsIn, treePath, type TreeMember } from "./tree-view.ts";

export interface TreeSendInput {
	sources: TreeSources;
	messageTo: MessageRule;
	lastNamed: ReadonlyMap<string, string>;
	groups: readonly string[];
	parentGone?: () => boolean;
}

export type DeliverableAddress = Extract<MessageAddress, { refusal?: undefined }>;

export type GroupRecipients =
	| { addresses: readonly DeliverableAddress[]; refusal?: undefined }
	| { refusal: string; addresses?: undefined };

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

function treeView(input: TreeSendInput) {
	const members = loadTreeMembers(input.sources);
	const self = members.find((member) => member.inbox === input.sources.self.inbox) ?? input.sources.self;
	const toward = (member: TreeMember) => memberFactsIn(members, self, member);
	const back = (member: TreeMember) => memberFactsIn(members, member, self);

	const reachable = (member: TreeMember) =>
		ruleMatches(input.messageTo, toward(member)) &&
		(member.messageFrom === undefined || ruleMatches(member.messageFrom, back(member)));

	const addressing: TreeAddressing = {
		members,
		self,
		lastNamed: input.lastNamed,
		reachable,
		groupHint: groupHint(input.groups),
	};

	return { members, self, toward, back, addressing };
}

function deliverableAddress(view: ReturnType<typeof treeView>, member: TreeMember, byName: string | undefined) {
	const { members, self, toward, back } = view;
	const isParent = member.inbox === self.parentInbox;

	return {
		recipient: { label: isParent ? "parent" : member.name, inbox: member.inbox },
		relation: isParent ? "parent" : member.parentInbox === self.inbox ? "child" : "other",
		rules: { messageFrom: member.messageFrom, receiver: toward(member), sender: back(member) },
		member: { id: member.id, name: member.name, agent: member.agent, byName, path: treePath(members, member) },
	} satisfies DeliverableAddress;
}

// WARNING: each member name blocks at most one spelling, so one more spelling than there are members always finds a free one.
function groupSpelling(addressing: TreeAddressing, to: string, rule: MessageRule) {
	return otherGroupSpellings(to, rule, addressing.members.length + 1).find(
		(spelling) => membersNamedBy(addressing, spelling).length === 0,
	);
}

function liveness(input: TreeSendInput, self: TreeMember) {
	let parentGone: boolean | undefined;

	return (member: TreeMember) => {
		if (!member.running) return false;

		if (member.inbox !== self.parentInbox || !input.parentGone) return true;
		parentGone ??= input.parentGone();

		return !parentGone;
	};
}

function selectedMembers(view: ReturnType<typeof treeView>, rule: MessageRule, live: (member: TreeMember) => boolean) {
	const { members, self, toward } = view;

	return members.filter(
		(member) => member !== self && member.inbox !== self.inbox && ruleMatches(rule, toward(member)) && live(member),
	);
}

export function resolveTreeGroup(input: TreeSendInput, to: string) {
	const view = treeView(input);
	const { addressing } = view;
	const parsed = parseGroupAddress(to);
	const named = membersNamedBy(addressing, to);

	if (parsed.refusal !== undefined) {
		return named.length > 0 ? undefined : ({ refusal: parsed.refusal } satisfies GroupRecipients);
	}

	if (named.length > 0) {
		return {
			refusal: groupCollisionRefusal(addressing, to, named, groupSpelling(addressing, to, parsed.rule)),
		} satisfies GroupRecipients;
	}

	const live = liveness(input, view.self);
	const receivers = reachableMembers(addressing, selectedMembers(view, parsed.rule, live));

	if (receivers.length === 0) {
		return {
			refusal: `Refused: "${to.trim()}" matches no running member you can reach. You can reach: ${reachableList(addressing, live)}.`,
		} satisfies GroupRecipients;
	}

	return {
		addresses: receivers.map((member) => deliverableAddress(view, member, undefined)),
	} satisfies GroupRecipients;
}

export function resolveTreeRecipient(input: TreeSendInput, to: string, kind: MessageKind) {
	const view = treeView(input);
	const { self } = view;
	const resolved = resolveTreeAddress(view.addressing, to);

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

	const address: MessageAddress = deliverableAddress(view, member, resolved.byName);

	return address;
}
