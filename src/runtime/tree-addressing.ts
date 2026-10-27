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
 * (`lastNamed`, kept per sender in the tree directory).
 *
 * Pure: the caller loads the view and decides who is reachable.
 */

/** At most this many members in a refusal (ADR 0006: a bounded list, at most 20 entries). */
const CANDIDATE_LIST_LIMIT = 20;

const PARENT_ADDRESS = "parent";

const ROOT_ADDRESS = "root";

export interface TreeAddressing {
	members: readonly TreeMember[];
	/** The sending member; it is one of `members`. */
	self: TreeMember;
	/** Name or path → the member id this sender last messaged under it. */
	lastNamed: ReadonlyMap<string, string>;
	/** Whether both sides' rules let the sender reach this member: the refusal lists only these. */
	reachable(member: TreeMember): boolean;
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
function describeTreeMember(members: readonly TreeMember[], member: TreeMember): string {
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

/** The bounded list of reachable members: `parent` and `root` by their address, the rest described. */
function reachableList(addressing: TreeAddressing): string {
	const { members, self } = addressing;

	const reachable = members
		.filter((member) => member !== self && member.running && !member.verifier && addressing.reachable(member))
		.map((member) => ({ member, rank: familyRank(addressing, member), path: treePath(members, member) ?? "" }))
		.toSorted((a, b) => a.rank - b.rank || byCodePoint(a.path, b.path) || byCodePoint(a.member.id, b.member.id));

	const entries = reachable.map(({ member, rank }) => {
		if (rank === 0) return PARENT_ADDRESS;

		return member.root ? ROOT_ADDRESS : describeTreeMember(members, member);
	});

	return entries.length > 0 ? bounded(entries) : "nobody";
}

function unknown(addressing: TreeAddressing, to: string): TreeResolution {
	return { refusal: `Refused: "${to}" is not a member you can reach. You can reach: ${reachableList(addressing)}.` };
}

function ambiguous(addressing: TreeAddressing, to: string, candidates: readonly TreeMember[]): TreeResolution {
	const listed = bounded(candidates.map((member) => describeTreeMember(addressing.members, member)));

	return { refusal: `Refused: "${to}" names ${candidates.length} members; use an id: ${listed}.` };
}

/**
 * The members a name or path matches, exact first and then in another case;
 * running members first, then exited ones. The sender itself counts only
 * when nobody else matches, so a member is never ambiguous with itself.
 */
function matching(addressing: TreeAddressing, to: string): TreeMember[] {
	const key = (member: TreeMember) => (to.includes("/") ? treePath(addressing.members, member) : member.name);
	const lower = to.toLowerCase();

	for (const same of [
		(member: TreeMember) => key(member) === to,
		(member: TreeMember) => key(member)?.toLowerCase() === lower,
	]) {
		const all = addressing.members.filter((member) => !member.root && same(member));
		const others = all.filter((member) => member !== addressing.self);
		const candidates = others.length > 0 ? others : all;
		const running = candidates.filter((member) => member.running);

		if (running.length > 0) return running;

		if (candidates.length > 0) return candidates;
	}

	return [];
}

function staleName(addressing: TreeAddressing, to: string, member: TreeMember): TreeResolution | undefined {
	const lastId = addressing.lastNamed.get(to);

	if (lastId === undefined || lastId === member.id) return undefined;
	const last = addressing.members.find((candidate) => candidate.id === lastId);
	const was = last ? describeTreeMember(addressing.members, last) : `a member no longer in the tree (id ${lastId})`;

	return {
		refusal: `Refused: "${to}" now names ${describeTreeMember(addressing.members, member)}, not ${was}, which you last messaged under that name; use an id.`,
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
	const candidates = matching(addressing, to);

	if (candidates.length > 1) return ambiguous(addressing, to, candidates);

	if (candidates.length === 0) return unknown(addressing, to);

	return staleName(addressing, to, candidates[0]) ?? { member: candidates[0], byName: to };
}

/** Resolve `to`; a member that is the sender itself is refused here, a stopped or verifier member by the caller. */
export function resolveTreeAddress(addressing: TreeAddressing, address: string): TreeResolution {
	const to = address.trim();

	if (!to) return unknown(addressing, to);
	const found = find(addressing, to);

	if (found.member === addressing.self) {
		return { refusal: `Refused: "${to}" is you; send to another member of your tree.` };
	}

	return found;
}
