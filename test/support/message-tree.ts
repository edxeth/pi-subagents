import type { RelationKeyword } from "../../src/agents/message-rule-syntax.ts";
import type { MemberFacts } from "../../src/messaging/message-rules.ts";

export interface FixtureMember {
	id: string;
	parent: string | undefined;
	agent: string | undefined;
}

function member(tree: readonly FixtureMember[], id: string) {
	const found = tree.find((candidate) => candidate.id === id);

	if (!found) throw new Error(`No member ${id} in the fixture tree.`);

	return found;
}

function ancestorChain(tree: readonly FixtureMember[], id: string) {
	const chain: string[] = [];

	for (let current = member(tree, id).parent; current !== undefined; current = member(tree, current).parent) {
		chain.push(current);
	}

	return chain;
}

export function memberFacts(tree: readonly FixtureMember[], ownerId: string, otherId: string) {
	const owner = member(tree, ownerId);
	const other = member(tree, otherId);
	const relations: RelationKeyword[] = [];
	const self = ownerId === otherId;

	if (!self) {
		if (owner.parent === otherId) relations.push("parent");

		if (other.parent === ownerId) relations.push("children");

		if (owner.parent !== undefined && owner.parent === other.parent) relations.push("siblings");

		if (ancestorChain(tree, ownerId).includes(otherId)) relations.push("ancestors");

		if (ancestorChain(tree, otherId).includes(ownerId)) relations.push("descendants");
	}

	return { self, root: other.parent === undefined, agent: other.agent, relations } satisfies MemberFacts;
}

export const ADR_TREE: readonly FixtureMember[] = [
	{ id: "root", parent: undefined, agent: undefined },
	{ id: "w1", parent: "root", agent: "worker" },
	{ id: "r1", parent: "root", agent: "reviewer" },
	{ id: "w2", parent: "w1", agent: "worker" },
	{ id: "s1", parent: "r1", agent: "scout" },
];

export const ENUMERATION_TREE: readonly FixtureMember[] = [
	{ id: "root", parent: undefined, agent: undefined },
	{ id: "a", parent: "root", agent: "worker" },
	{ id: "b", parent: "a", agent: "worker" },
	{ id: "c", parent: "a", agent: "scout" },
	{ id: "d", parent: "root", agent: "reviewer" },
	{ id: "e", parent: "c", agent: "worker" },
	{ id: "f", parent: "d", agent: "scout" },
];
