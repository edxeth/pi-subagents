import type { MessageRule, RelationKeyword } from "../../agents/message-rule-syntax.ts";
import type { MemberFacts } from "../message-rules.ts";

export interface TreeMember {
	id: string;
	aliases: readonly string[];
	name: string;
	agent: string | undefined;
	inbox: string;
	parentInbox: string | undefined;
	root: boolean;
	sessionFile: string | undefined;
	running: boolean;
	verifier: boolean;
	messageTo: MessageRule | undefined;
	messageFrom: MessageRule | undefined;
}

export const ENVELOPE_RELATIONS = ["parent", "child", "descendant", "sibling", "other"] as const;

export type EnvelopeRelation = (typeof ENVELOPE_RELATIONS)[number];

export const ROOT_NAME = "root";

export function parentIn(members: readonly TreeMember[], member: TreeMember) {
	if (member.parentInbox === undefined) return undefined;

	return members.find((candidate) => candidate.inbox === member.parentInbox);
}

function ancestorsOf(members: readonly TreeMember[], member: TreeMember) {
	const chain: TreeMember[] = [];

	for (let up = parentIn(members, member); up && up !== member && !chain.includes(up); up = parentIn(members, up)) {
		chain.push(up);
	}

	return chain;
}

export function isDescendantOf(members: readonly TreeMember[], ancestor: TreeMember, member: TreeMember) {
	return ancestorsOf(members, member).some((up) => up.inbox === ancestor.inbox);
}

export function treePath(members: readonly TreeMember[], member: TreeMember) {
	const chain = [member, ...ancestorsOf(members, member)];
	const top = chain.at(-1);

	if (!top?.root) return undefined;

	return chain
		.toReversed()
		.map((step) => (step.root ? ROOT_NAME : step.name))
		.join("/");
}

export function memberFactsIn(members: readonly TreeMember[], owner: TreeMember, other: TreeMember) {
	const self = owner.inbox === other.inbox;
	const relations: RelationKeyword[] = [];

	if (!self) {
		if (owner.parentInbox !== undefined && owner.parentInbox === other.inbox) relations.push("parent");

		if (other.parentInbox !== undefined && other.parentInbox === owner.inbox) relations.push("children");

		if (owner.parentInbox !== undefined && owner.parentInbox === other.parentInbox) relations.push("siblings");

		if (relations.includes("parent") || ancestorsOf(members, owner).includes(other)) relations.push("ancestors");

		if (relations.includes("children") || ancestorsOf(members, other).includes(owner)) relations.push("descendants");
	}

	return { self, root: other.root, agent: other.agent, relations } satisfies MemberFacts;
}

export function envelopeRelationOf(facts: MemberFacts) {
	if (facts.relations.includes("parent")) return "parent";

	if (facts.relations.includes("children")) return "child";

	if (facts.relations.includes("descendants")) return "descendant";

	return facts.relations.includes("siblings") ? "sibling" : "other";
}

export function relationIn(members: readonly TreeMember[], owner: TreeMember, other: TreeMember) {
	return envelopeRelationOf(memberFactsIn(members, owner, other)) satisfies EnvelopeRelation;
}
