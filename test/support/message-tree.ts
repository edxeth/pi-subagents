import type { RelationKeyword } from "../../src/agents/message-rule-syntax.ts";
import type { MemberFacts } from "../../src/runtime/message-rules.ts";

/**
 * Fixture trees for the message rules (ADR 0006, "Rules in agent files"). A
 * tree is a list of members with their parent and agent; the top-level
 * session has neither. `memberFacts` states how one member sees another the way
 * the tree directory of ticket 12 will: every relation that holds, the agent,
 * and whether the other member is the top-level session or the member itself.
 */

export interface FixtureMember {
	id: string;
	parent: string | undefined;
	agent: string | undefined;
}

function member(tree: readonly FixtureMember[], id: string): FixtureMember {
	const found = tree.find((candidate) => candidate.id === id);

	if (!found) throw new Error(`No member ${id} in the fixture tree.`);

	return found;
}

/** The ids from the member's parent up to the top-level session. */
function ancestorChain(tree: readonly FixtureMember[], id: string): string[] {
	const chain: string[] = [];

	for (let current = member(tree, id).parent; current !== undefined; current = member(tree, current).parent) {
		chain.push(current);
	}

	return chain;
}

export function memberFacts(tree: readonly FixtureMember[], ownerId: string, otherId: string): MemberFacts {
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

	return { self, root: other.parent === undefined, agent: other.agent, relations };
}

/**
 * The ADR's illustration: the top-level session `root`; its children `w1`
 * (worker) and `r1` (reviewer); `w1`'s child `w2` (worker); `r1`'s child `s1` (scout).
 */
export const ADR_TREE: readonly FixtureMember[] = [
	{ id: "root", parent: undefined, agent: undefined },
	{ id: "w1", parent: "root", agent: "worker" },
	{ id: "r1", parent: "root", agent: "reviewer" },
	{ id: "w2", parent: "w1", agent: "worker" },
	{ id: "s1", parent: "r1", agent: "scout" },
];

/**
 * The enumeration fixture: 7 members, 3 agents, three levels below the top,
 * with siblings of different agents (`b`, `c`), cousins, and the same agent
 * at several depths.
 *
 *     root
 *     ├── a (worker)
 *     │   ├── b (worker)
 *     │   └── c (scout)
 *     │       └── e (worker)
 *     └── d (reviewer)
 *         └── f (scout)
 */
export const ENUMERATION_TREE: readonly FixtureMember[] = [
	{ id: "root", parent: undefined, agent: undefined },
	{ id: "a", parent: "root", agent: "worker" },
	{ id: "b", parent: "a", agent: "worker" },
	{ id: "c", parent: "a", agent: "scout" },
	{ id: "d", parent: "root", agent: "reviewer" },
	{ id: "e", parent: "c", agent: "worker" },
	{ id: "f", parent: "d", agent: "scout" },
];
