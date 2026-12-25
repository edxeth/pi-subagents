import type { MessageRule } from "../../agents/message-rule-syntax.ts";
import { SUBAGENT_RESUME_TOOL_NAME } from "../../tools/tool-names.ts";
import type { MessageKind } from "../inbox.ts";
import { type ReceiverRuleFacts, ruleMatches } from "../message-rules.ts";
import type { MessageRecipient } from "../message-sender.ts";
import { type Refusal, refused } from "../../text/refusal.ts";
import { groupHint, type GroupRule, otherGroupSpellings, parseGroupAddress } from "./group-address.ts";
import {
	groupCollisionRefusal,
	membersNamedBy,
	reachableList,
	reachableMembers,
	resolveTreeAddress,
	shownId,
	type TreeAddressing,
} from "./tree-addressing.ts";
import { loadTreeMembers, type TreeSources } from "./tree-members.ts";
import { type EnvelopeRelation, envelopeRelationOf, memberFactsIn, treePath, type TreeMember } from "./tree-view.ts";

export interface TreeSendInput {
	sources: TreeSources;
	messageTo: MessageRule;
	lastNamed: ReadonlyMap<string, string>;
	groups: readonly string[];
	parentGone?: () => boolean;
}

export interface AddressedMember {
	id: string;
	name: string;
	agent: string | undefined;
	byName: string | undefined;
	path: string | undefined;
}

export interface DeliverableAddress {
	recipient: MessageRecipient;
	relation: EnvelopeRelation;
	rules: ReceiverRuleFacts;
	member: AddressedMember;
	refusal?: undefined;
}

export type MessageAddress = DeliverableAddress | { refusal: Refusal };

export type GroupRecipients =
	| { addresses: readonly DeliverableAddress[]; refusal?: undefined }
	| { refusal: Refusal; addresses?: undefined };

function verifierRefusal(member: TreeMember) {
	return refused(
		`${member.name} (${shownId(member)}) is part of an llm-as-a-verifier run; its attempts stay independent and take no messages.`,
	);
}

function stoppedRefusal(member: TreeMember) {
	if (member.root) return refused("the top-level session (root) is not running, so no message reaches it.");
	const ended = `${member.name} (${shownId(member)}) has ended, so no message reaches it.`;

	if (!member.sessionFile) {
		return refused(
			`${ended} It ran with no-session and kept no session file, so it cannot be resumed; launch a new subagent and put the message in its task.`,
		);
	}

	return refused(
		`${ended} Use ${SUBAGENT_RESUME_TOOL_NAME} with sessionFile ${member.sessionFile} and put the message in its task.`,
	);
}

function treeView(input: TreeSendInput) {
	const members = loadTreeMembers(input.sources);
	const { self } = input.sources;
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

	return { members, toward, back, addressing };
}

function deliverableAddress(view: ReturnType<typeof treeView>, member: TreeMember, byName: string | undefined) {
	const receiver = view.toward(member);
	const relation = envelopeRelationOf(receiver);

	return {
		recipient: { label: relation === "parent" ? "parent" : member.name, inbox: member.inbox },
		relation,
		rules: { messageFrom: member.messageFrom, receiver, sender: view.back(member) },
		member: { id: member.id, name: member.name, agent: member.agent, byName, path: treePath(view.members, member) },
	} satisfies DeliverableAddress;
}

// WARNING: each member name blocks at most one spelling, so one more spelling than there are members always finds a free one.
function groupSpelling(addressing: TreeAddressing, to: string, rule: GroupRule) {
	return otherGroupSpellings(to, rule, addressing.members.length + 1).find(
		(spelling) => membersNamedBy(addressing, spelling).length === 0,
	);
}

function liveness(input: TreeSendInput, view: ReturnType<typeof treeView>) {
	let parentGone: boolean | undefined;

	return (member: TreeMember) => {
		if (!member.running) return false;

		if (!input.parentGone || envelopeRelationOf(view.toward(member)) !== "parent") return true;
		parentGone ??= input.parentGone();

		return !parentGone;
	};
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

	const live = liveness(input, view);

	const receivers = reachableMembers(
		addressing,
		view.members.filter((member) => ruleMatches(parsed.rule, view.toward(member)) && live(member)),
	);

	if (receivers.length === 0) {
		return {
			refusal: refused(
				`"${to.trim()}" matches no running member you can reach. You can reach: ${reachableList(addressing, live)}.`,
			),
		} satisfies GroupRecipients;
	}

	return {
		addresses: receivers.map((member) => deliverableAddress(view, member, undefined)),
	} satisfies GroupRecipients;
}

export function resolveTreeRecipient(input: TreeSendInput, to: string, kind: MessageKind) {
	const view = treeView(input);
	const resolved = resolveTreeAddress(view.addressing, to);

	if (resolved.refusal !== undefined) return { refusal: resolved.refusal } satisfies MessageAddress;
	const { member, byName } = resolved;

	if (member.verifier) return { refusal: verifierRefusal(member) } satisfies MessageAddress;
	const address = deliverableAddress(view, member, byName);

	if (!member.running && !(address.relation === "parent" && kind === "question")) {
		return { refusal: stoppedRefusal(member) } satisfies MessageAddress;
	}

	return address;
}
