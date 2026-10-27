import {
	type AddressingWords,
	describeTreeMember,
	reachableList,
	resolveTreeAddress,
	type TreeAddressing,
	type TreeResolution,
} from "./tree-addressing.ts";
import { isDescendantOf, treePath, type TreeMember } from "./tree-view.ts";

/**
 * Which members of its tree a member may observe (ADR 0006, "Observation";
 * ticket 13): only its own descendants, at any depth. `who` is resolved like a
 * message's `to` (`tree-addressing.ts`: a member id, a run id this session's
 * launches reported, a tree path or a unique name), with the same refusals for
 * an unknown, ambiguous or stale address, which list the members the observer
 * can observe. A member that resolves but is not below the observer (its
 * parent, an ancestor, a sibling, a cousin, the top-level session) is refused
 * naming the rule. An llm-as-a-verifier run is never observable: it has no
 * single session to show.
 *
 * Pure and typebox-free: `observable-descendants.ts` loads the view.
 */

export interface ObserverView {
	members: readonly TreeMember[];
	/** The observing member; it is one of `members`. */
	self: TreeMember;
	/** Name or path → the member id this observer last observed under it. */
	lastNamed: ReadonlyMap<string, string>;
}

const OBSERVATION_WORDS: AddressingWords = {
	verb: "observe",
	noneAllowed: "none of them is below you",
	pastVerb: "observed",
	notSelf: "you observe only the members below you",
};

const DESCENDANT_RULE = "a member observes only its own descendants (its children, their children and deeper)";

function addressingOf(view: ObserverView): TreeAddressing {
	const members = view.members.filter((member) => !member.verifier);

	return {
		members,
		self: view.self,
		lastNamed: view.lastNamed,
		reachable: (member) => isDescendantOf(members, view.self, member),
		words: OBSERVATION_WORDS,
	};
}

/** The same order on every machine, unlike a locale comparison. */
function byCodePoint(a: string, b: string): number {
	return a < b ? -1 : a > b ? 1 : 0;
}

/** The running members below the observer: its direct children first, then the rest by tree path and id. */
export function observableMembers(view: ObserverView): TreeMember[] {
	const addressing = addressingOf(view);
	const { members, self } = addressing;

	return members
		.filter((member) => member.running && addressing.reachable(member))
		.map((member) => ({
			member,
			rank: member.parentInbox === self.inbox ? 0 : 1,
			path: treePath(members, member) ?? "",
		}))
		.toSorted((a, b) => a.rank - b.rank || byCodePoint(a.path, b.path) || byCodePoint(a.member.id, b.member.id))
		.map(({ member }) => member);
}

/** The member `who` names, when it is below the observer; otherwise the refusal the model reads. */
export function resolveObservedMember(view: ObserverView, who: string): TreeResolution {
	const addressing = addressingOf(view);
	const resolved = resolveTreeAddress(addressing, who);

	if (resolved.member === undefined || addressing.reachable(resolved.member)) return resolved;

	return {
		refusal: `Refused: ${describeTreeMember(addressing.members, resolved.member)} is not below you in the tree: ${DESCENDANT_RULE}. You can observe: ${reachableList(addressing)}.`,
	};
}
