import { parentIn, treePath, type TreeMember } from "./tree-view.ts";

/**
 * Which member a model's `to` names (ADR 0006, "Topology and the tool", item
 * 2): `parent`, `root`, a member id (or a run id this session's launches
 * reported), a tree path such as `root/auth-scout`, or a bare name when it is
 * unique in the tree. Every refusal tells the model what it can do instead
 * (ADR 0006, "Receipts": refused).
 *
 * A name or path matches running members first; only when none runs does it
 * match exited ones, so a name a running member holds is never ambiguous
 * with an exited namesake. A name that now resolves to another member than the
 * one this sender last messaged under it is refused with both candidates
 * (`lastNamed`, kept per sender in the tree directory). The check covers every
 * spelling resolution accepted: a name that matched exactly checks only that
 * spelling, so names that differ only in case stay apart; a name that matched
 * in another case checks every remembered spelling of it in any case.
 *
 * Pure: the caller loads the view and decides who is reachable. Messaging
 * (`tree-send.ts`) and observation (`observed-members.ts`) share it; only the
 * words of the refusals differ.
 */

/** At most this many members in a refusal (ADR 0006: a bounded list, at most 20 entries). */
const CANDIDATE_LIST_LIMIT = 20;

const PARENT_ADDRESS = "parent";

const ROOT_ADDRESS = "root";

/** How the refusals name what the caller does with a member. */
export interface AddressingWords {
	/** "reach", as in "You can reach: …". */
	verb: string;
	/** Why none of several running candidates may be addressed. */
	noneAllowed: string;
	/** "messaged", as in "which you last messaged under that name". */
	pastVerb: string;
	/** What to do instead of addressing yourself. */
	notSelf: string;
}

const MESSAGE_WORDS: AddressingWords = {
	verb: "reach",
	noneAllowed: "your rules reach none of them",
	pastVerb: "messaged",
	notSelf: "send to another member of your tree",
};

export interface TreeAddressing {
	members: readonly TreeMember[];
	/** The sending member; it is one of `members`. */
	self: TreeMember;
	/** Name or path → the member id this sender last messaged under it. */
	lastNamed: ReadonlyMap<string, string>;
	/** Whether both sides' rules let the sender reach this member: the refusal lists only these. */
	reachable(member: TreeMember): boolean;
	/** The words of the refusals; messaging's by default. */
	words?: AddressingWords;
}

function wordsOf(addressing: TreeAddressing): AddressingWords {
	return addressing.words ?? MESSAGE_WORDS;
}

/** The resolved member; `byName` is the name or path the model wrote, when it addressed by one. */
export type TreeResolution =
	| { member: TreeMember; byName: string | undefined; refusal?: undefined }
	| { refusal: string; member?: undefined; byName?: undefined };

/** The id a model should use: the run id this session's launch reported for its child, otherwise the member id. */
function shownId(member: TreeMember): string {
	return member.aliases[0] ?? member.id;
}

/** "scout (worker, id 1a2b3c4d, root/lead/scout)". */
export function describeTreeMember(members: readonly TreeMember[], member: TreeMember): string {
	const agent = member.agent ?? (member.root ? "top-level session" : "subagent");
	const path = treePath(members, member);

	return `${member.name} (${agent}, id ${shownId(member)}${path ? `, ${path}` : ""})`;
}

function bounded(entries: readonly string[]): string {
	const shown = entries.slice(0, CANDIDATE_LIST_LIMIT);
	const hidden = entries.length - shown.length;

	return hidden > 0 ? `${shown.join(", ")}, and ${hidden} more` : shown.join(", ");
}

/** The same order on every machine, unlike a locale comparison. */
function byCodePoint(a: string, b: string): number {
	return a < b ? -1 : a > b ? 1 : 0;
}

/** Family first (parent, children), then everyone else by tree path. */
function familyRank(addressing: TreeAddressing, member: TreeMember): number {
	if (member.inbox === addressing.self.parentInbox) return 0;

	return member.parentInbox === addressing.self.inbox ? 1 : 2;
}

/** The members the sender's and each receiver's rules let it reach, family first, then by tree path and id. */
function reachableFamilyFirst(
	addressing: TreeAddressing,
	members: readonly TreeMember[],
): Array<{ member: TreeMember; rank: number }> {
	return members
		.flatMap((member) =>
			!member.verifier && addressing.reachable(member)
				? [{ member, rank: familyRank(addressing, member), path: treePath(addressing.members, member) ?? "" }]
				: [],
		)
		.toSorted((a, b) => a.rank - b.rank || byCodePoint(a.path, b.path) || byCodePoint(a.member.id, b.member.id));
}

/** The bounded list of reachable members: `parent` and `root` by their address, the rest described. */
export function reachableList(addressing: TreeAddressing): string {
	const { members, self } = addressing;

	const reachable = reachableFamilyFirst(
		addressing,
		members.filter((member) => member !== self && member.running),
	);

	const entries = reachable.map(({ member, rank }) => {
		if (rank === 0) return PARENT_ADDRESS;

		return member.root ? ROOT_ADDRESS : describeTreeMember(members, member);
	});

	return entries.length > 0 ? bounded(entries) : "nobody";
}

function unknown(addressing: TreeAddressing, to: string): TreeResolution {
	const { verb } = wordsOf(addressing);

	return {
		refusal: `Refused: "${to}" is not a member you can ${verb}. You can ${verb}: ${reachableList(addressing)}.`,
	};
}

/**
 * Several members match: the ones the sender can message now are the
 * alternatives, family first, like the list of an unknown address. A
 * candidate that has ended or that the rules forbid is never suggested.
 */
function ambiguous(addressing: TreeAddressing, to: string, candidates: readonly TreeMember[]): TreeResolution {
	const count = candidates.length;
	const running = candidates.filter((member) => member.running);
	const reachable = reachableFamilyFirst(addressing, running);

	const words = wordsOf(addressing);

	if (reachable.length === 0) {
		const why = running.length === 0 ? "none of them is running" : words.noneAllowed;

		return {
			refusal: `Refused: "${to}" names ${count} members, and ${why}. You can ${words.verb}: ${reachableList(addressing)}.`,
		};
	}

	const listed = bounded(reachable.map(({ member }) => describeTreeMember(addressing.members, member)));

	return {
		refusal:
			reachable.length === count
				? `Refused: "${to}" names ${count} members; use an id: ${listed}.`
				: `Refused: "${to}" names ${count} members; you can ${words.verb}: ${listed}.`,
	};
}

/** The members a name or path matched, and whether it matched exactly or only in another case. */
interface NameMatch {
	candidates: TreeMember[];
	exact: boolean;
}

/**
 * The members a name or path matches, exact first and then in another case;
 * running members first, then exited ones. The sender itself counts only
 * when nobody else matches, so a member is never ambiguous with itself.
 */
function matching(addressing: TreeAddressing, to: string): NameMatch {
	const key = (member: TreeMember) => (to.includes("/") ? treePath(addressing.members, member) : member.name);
	const lower = to.toLowerCase();

	for (const [exact, same] of [
		[true, (member: TreeMember) => key(member) === to],
		[false, (member: TreeMember) => key(member)?.toLowerCase() === lower],
	] as const) {
		const all = addressing.members.filter((member) => !member.root && same(member));
		const others = all.filter((member) => member !== addressing.self);
		const candidates = others.length > 0 ? others : all;
		const running = candidates.filter((member) => member.running);

		if (running.length > 0) return { candidates: running, exact };

		if (candidates.length > 0) return { candidates, exact };
	}

	return { candidates: [], exact: true };
}

/**
 * The remembered spellings that resolution would read as `to`: only `to`
 * itself after an exact match; after a match in another case, every name (or
 * every path) equal to it in any case.
 */
function rememberedSpellings(addressing: TreeAddressing, to: string, exact: boolean): string[] {
	if (exact) return [to];
	const lower = to.toLowerCase();
	const isPath = to.includes("/");

	return [...addressing.lastNamed.keys()].filter((key) => key.includes("/") === isPath && key.toLowerCase() === lower);
}

function staleName(
	addressing: TreeAddressing,
	to: string,
	member: TreeMember,
	exact: boolean,
): TreeResolution | undefined {
	const lastId = rememberedSpellings(addressing, to, exact)
		.map((key) => addressing.lastNamed.get(key))
		.find((id) => id !== undefined && id !== member.id);

	if (lastId === undefined) return undefined;
	const last = addressing.members.find((candidate) => candidate.id === lastId);
	const was = last ? describeTreeMember(addressing.members, last) : `a member no longer in the tree (id ${lastId})`;

	return {
		refusal: `Refused: "${to}" now names ${describeTreeMember(addressing.members, member)}, not ${was}, which you last ${wordsOf(addressing).pastVerb} under that name; use an id.`,
	};
}

function byKeyword(addressing: TreeAddressing, to: string): TreeResolution | undefined {
	const word = to.toLowerCase();

	if (word === PARENT_ADDRESS) {
		const parent = parentIn(addressing.members, addressing.self);

		return parent ? { member: parent, byName: undefined } : unknown(addressing, to);
	}

	if (word !== ROOT_ADDRESS) return undefined;
	const root = addressing.members.find((member) => member.root);

	return root ? { member: root, byName: undefined } : unknown(addressing, to);
}

function find(addressing: TreeAddressing, to: string): TreeResolution {
	const keyword = byKeyword(addressing, to);

	if (keyword) return keyword;
	const byId = addressing.members.find((member) => member.id === to || member.aliases.includes(to));

	if (byId) return { member: byId, byName: undefined };
	const { candidates, exact } = matching(addressing, to);

	if (candidates.length > 1) return ambiguous(addressing, to, candidates);

	if (candidates.length === 0) return unknown(addressing, to);

	return staleName(addressing, to, candidates[0], exact) ?? { member: candidates[0], byName: to };
}

/** Resolve `to`; a member that is the sender itself is refused here, a stopped or verifier member by the caller. */
export function resolveTreeAddress(addressing: TreeAddressing, address: string): TreeResolution {
	const to = address.trim();

	if (!to) return unknown(addressing, to);
	const found = find(addressing, to);

	if (found.member === addressing.self) {
		return { refusal: `Refused: "${to}" is you; ${wordsOf(addressing).notSelf}.` };
	}

	return found;
}
