import type { MessageRule, RelationKeyword } from "../agents/message-rule-syntax.ts";
import type { MemberFacts } from "./message-rules.ts";

/**
 * One session's view of its subagent tree (ADR 0006, "Identity"; ticket 12):
 * the members its runtime knows from the tree directory
 * (`src/session/tree-directory.ts`), from its own launch (its parent) and from
 * its own running registry (its children), joined by inbox. Every relation is
 * derived here from the parent links of the records, never from a letter
 * field, and both the sender's tool and the receiver's intake read relations
 * from this one function, so the two ends evaluate the rules alike.
 *
 * Pure: no file access, typebox-free.
 */

export interface TreeMember {
	/** The member id (`memberIdForInbox`, or `root`). */
	id: string;
	/** Other ids this session knows the member by: the run ids its launches and resumes reported. */
	aliases: readonly string[];
	name: string;
	/** The agent file the member was launched from; undefined for the top-level session and a launch without one. */
	agent: string | undefined;
	inbox: string;
	/** The inbox of the member's parent; undefined for the top-level session or a parent nobody recorded. */
	parentInbox: string | undefined;
	root: boolean;
	/** The session file a resume needs; undefined for a session that keeps none. */
	sessionFile: string | undefined;
	/** Its process runs: the record says so and the process exists, or this session's registry runs it. */
	running: boolean;
	/** Part of an llm-as-a-verifier run: it takes no messages and is listed nowhere. */
	verifier: boolean;
	/** The launch-time rules; undefined when this session's runtime does not know them. */
	messageTo: MessageRule | undefined;
	messageFrom: MessageRule | undefined;
}

/** How another member relates to a receiver, as its envelope names it (ADR 0006, "Envelope the receiver reads"). */
export type EnvelopeRelation = "parent" | "child" | "descendant" | "sibling" | "other";

/** The member's parent in the view, or undefined. */
export function parentIn(members: readonly TreeMember[], member: TreeMember): TreeMember | undefined {
	if (member.parentInbox === undefined) return undefined;

	return members.find((candidate) => candidate.inbox === member.parentInbox);
}

/** The ancestors from the parent up, stopping at a link the view lacks or at a cycle. */
function ancestorsOf(members: readonly TreeMember[], member: TreeMember): TreeMember[] {
	const chain: TreeMember[] = [];

	for (let up = parentIn(members, member); up && up !== member && !chain.includes(up); up = parentIn(members, up)) {
		chain.push(up);
	}

	return chain;
}

/**
 * Whether `member` sits below `ancestor`: a child, a child's child, or deeper.
 * Only links the view holds count, so a member below a missing record is not
 * found (ADR 0006, "Observation": a member observes only its descendants).
 */
export function isDescendantOf(members: readonly TreeMember[], ancestor: TreeMember, member: TreeMember): boolean {
	return ancestorsOf(members, member).some((up) => up.inbox === ancestor.inbox);
}

/**
 * The tree path, such as `root/auth-scout/fixer`: the names from the top-level
 * session down. Undefined when the chain does not reach the top-level session
 * in this view (a parent nobody recorded).
 */
export function treePath(members: readonly TreeMember[], member: TreeMember): string | undefined {
	const chain = [member, ...ancestorsOf(members, member)];
	const top = chain.at(-1);

	if (!top?.root) return undefined;

	return chain
		.toReversed()
		.map((step) => (step.root ? "root" : step.name))
		.join("/");
}

/** How `other` relates to `owner`: every relation that holds, for the rules of `owner`'s side. */
export function memberFactsIn(members: readonly TreeMember[], owner: TreeMember, other: TreeMember): MemberFacts {
	const self = owner.inbox === other.inbox;
	const relations: RelationKeyword[] = [];

	// Parent, children and siblings compare the recorded links, so they hold even when the parent's own record is missing.
	if (!self) {
		if (owner.parentInbox !== undefined && owner.parentInbox === other.inbox) relations.push("parent");

		if (other.parentInbox !== undefined && other.parentInbox === owner.inbox) relations.push("children");

		if (owner.parentInbox !== undefined && owner.parentInbox === other.parentInbox) relations.push("siblings");

		// A parent is also an ancestor, a child also a descendant.
		if (relations.includes("parent") || ancestorsOf(members, owner).includes(other)) relations.push("ancestors");

		if (relations.includes("children") || ancestorsOf(members, other).includes(owner)) relations.push("descendants");
	}

	return { self, root: other.root, agent: other.agent, relations };
}

/** The envelope's relation for these facts: the closest one, then "other" (a cousin, an ancestor above the parent). */
export function envelopeRelationOf(facts: MemberFacts): EnvelopeRelation {
	if (facts.relations.includes("parent")) return "parent";

	if (facts.relations.includes("children")) return "child";

	if (facts.relations.includes("descendants")) return "descendant";

	return facts.relations.includes("siblings") ? "sibling" : "other";
}
