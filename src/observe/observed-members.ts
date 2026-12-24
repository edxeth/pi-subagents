import {
	type AddressingWords,
	describeTreeMember,
	reachableList,
	resolveTreeAddress,
	type TreeAddressing,
	type TreeResolution,
} from "../messaging/tree/tree-addressing.ts";
import { isDescendantOf, treePath, type TreeMember } from "../messaging/tree/tree-view.ts";

export interface ObserverView {
	members: readonly TreeMember[];
	self: TreeMember;
	lastNamed: ReadonlyMap<string, string>;
}

const OBSERVATION_WORDS: AddressingWords = {
	verb: "observe",
	noneAllowed: "none of them is below you",
	pastVerb: "observed",
	notSelf: "you observe only the members below you",
};

const DESCENDANT_RULE = "a member observes only its own descendants (its children, their children and deeper)";

function addressingOf(view: ObserverView) {
	const members = view.members.filter((member) => !member.verifier);

	return {
		members,
		self: view.self,
		lastNamed: view.lastNamed,
		reachable: (member) => isDescendantOf(members, view.self, member),
		words: OBSERVATION_WORDS,
	} satisfies TreeAddressing;
}

function byCodePoint(a: string, b: string) {
	return a < b ? -1 : a > b ? 1 : 0;
}

export function observableMembers(view: ObserverView) {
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

export function resolveObservedMember(view: ObserverView, who: string) {
	const addressing = addressingOf(view);
	const resolved = resolveTreeAddress(addressing, who);

	if (resolved.member === undefined || addressing.reachable(resolved.member)) return resolved;

	return {
		refusal: `Refused: ${describeTreeMember(addressing.members, resolved.member)} is not below you in the tree: ${DESCENDANT_RULE}. You can observe: ${reachableList(addressing)}.`,
	} satisfies TreeResolution;
}
