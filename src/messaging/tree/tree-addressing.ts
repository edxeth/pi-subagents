import { type Refusal, refused } from "../../text/refusal.ts";
import { parentIn, relationIn, treePath, type TreeMember } from "./tree-view.ts";

const CANDIDATE_LIST_LIMIT = 20;

const PARENT_ADDRESS = "parent";

const ROOT_ADDRESS = "root";

export interface AddressingWords {
	verb: string;
	noneAllowed: string;
	pastVerb: string;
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
	self: TreeMember;
	lastNamed: ReadonlyMap<string, string>;
	reachable(member: TreeMember): boolean;
	words?: AddressingWords;
	groupHint?: string;
}

function wordsOf(addressing: TreeAddressing) {
	return addressing.words ?? MESSAGE_WORDS;
}

export type TreeResolution =
	| { member: TreeMember; byName: string | undefined; refusal?: undefined }
	| { refusal: Refusal; member?: undefined; byName?: undefined };

export function shownId(member: TreeMember) {
	return member.aliases[0] ?? member.id;
}

export function describeTreeMember(members: readonly TreeMember[], member: TreeMember) {
	const agent = member.agent ?? (member.root ? "top-level session" : "subagent");
	const path = treePath(members, member);

	return `${member.name} (${agent}, id ${shownId(member)}${path ? `, ${path}` : ""})`;
}

function bounded(entries: readonly string[]) {
	const shown = entries.slice(0, CANDIDATE_LIST_LIMIT);
	const hidden = entries.length - shown.length;

	return hidden > 0 ? `${shown.join(", ")}, and ${hidden} more` : shown.join(", ");
}

function byCodePoint(a: string, b: string) {
	return a < b ? -1 : a > b ? 1 : 0;
}

function familyRank(addressing: TreeAddressing, member: TreeMember) {
	const relation = relationIn(addressing.members, addressing.self, member);

	if (relation === "parent") return 0;

	return relation === "child" ? 1 : 2;
}

function reachableFamilyFirst(addressing: TreeAddressing, members: readonly TreeMember[]) {
	return members
		.flatMap((member) =>
			!member.verifier && addressing.reachable(member)
				? [{ member, rank: familyRank(addressing, member), path: treePath(addressing.members, member) ?? "" }]
				: [],
		)
		.toSorted((a, b) => a.rank - b.rank || byCodePoint(a.path, b.path) || byCodePoint(a.member.id, b.member.id));
}

export function reachableMembers(addressing: TreeAddressing, members: readonly TreeMember[]) {
	return reachableFamilyFirst(addressing, members).map(({ member }) => member);
}

export function reachableList(addressing: TreeAddressing, live = (member: TreeMember) => member.running) {
	const { members, self } = addressing;

	const reachable = reachableFamilyFirst(
		addressing,
		members.filter((member) => member !== self && live(member)),
	);

	const entries = reachable.map(({ member, rank }) => {
		if (rank === 0) return PARENT_ADDRESS;

		return member.root ? ROOT_ADDRESS : describeTreeMember(members, member);
	});

	return entries.length > 0 ? bounded(entries) : "nobody";
}

function unknown(addressing: TreeAddressing, to: string) {
	const { verb } = wordsOf(addressing);
	const hint = addressing.groupHint ? ` ${addressing.groupHint}` : "";

	return {
		refusal: refused(`"${to}" is not a member you can ${verb}. You can ${verb}: ${reachableList(addressing)}.${hint}`),
	} satisfies TreeResolution;
}

function ambiguous(addressing: TreeAddressing, to: string, candidates: readonly TreeMember[]) {
	const count = candidates.length;
	const running = candidates.filter((member) => member.running);
	const reachable = reachableFamilyFirst(addressing, running);

	const words = wordsOf(addressing);

	if (reachable.length === 0) {
		const why = running.length === 0 ? "none of them is running" : words.noneAllowed;

		return {
			refusal: refused(
				`"${to}" names ${count} members, and ${why}. You can ${words.verb}: ${reachableList(addressing)}.`,
			),
		} satisfies TreeResolution;
	}

	const listed = bounded(reachable.map(({ member }) => describeTreeMember(addressing.members, member)));

	return {
		refusal: refused(
			reachable.length === count
				? `"${to}" names ${count} members; use an id: ${listed}.`
				: `"${to}" names ${count} members; you can ${words.verb}: ${listed}.`,
		),
	} satisfies TreeResolution;
}

interface NameMatch {
	candidates: TreeMember[];
	exact: boolean;
}

function matching(addressing: TreeAddressing, to: string) {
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

		if (running.length > 0) return { candidates: running, exact } satisfies NameMatch;

		if (candidates.length > 0) return { candidates, exact } satisfies NameMatch;
	}

	return { candidates: [], exact: true } satisfies NameMatch;
}

export function membersNamedBy(addressing: TreeAddressing, address: string) {
	const to = address.trim();
	const byId = addressing.members.filter((member) => member.id === to || member.aliases.includes(to));
	const named = byId.length > 0 ? byId : matching(addressing, to).candidates;

	return named.filter((member) => member !== addressing.self);
}

export function groupCollisionRefusal(
	addressing: TreeAddressing,
	to: string,
	named: readonly TreeMember[],
	groupSpelling: string | undefined,
) {
	const listed = bounded(named.map((member) => describeTreeMember(addressing.members, member)));

	const member =
		named.length === 1
			? `To message the member, use its id "${shownId(named[0])}"`
			: "To message one of them, use its id";

	const group = groupSpelling ? `to message the group, write "${groupSpelling}"` : "the group has no other spelling";

	return refused(
		`"${to.trim()}" reads as a group address and also names ${listed}; nothing was sent. ${member}; ${group}.`,
	);
}

function rememberedSpellings(addressing: TreeAddressing, to: string, exact: boolean) {
	if (exact) return [to];
	const lower = to.toLowerCase();
	const isPath = to.includes("/");

	return [...addressing.lastNamed.keys()].filter((key) => key.includes("/") === isPath && key.toLowerCase() === lower);
}

function staleName(addressing: TreeAddressing, to: string, member: TreeMember, exact: boolean) {
	const lastId = rememberedSpellings(addressing, to, exact)
		.map((key) => addressing.lastNamed.get(key))
		.find((id) => id !== undefined && id !== member.id);

	if (lastId === undefined) return undefined;
	const last = addressing.members.find((candidate) => candidate.id === lastId);
	const was = last ? describeTreeMember(addressing.members, last) : `a member no longer in the tree (id ${lastId})`;

	return {
		refusal: refused(
			`"${to}" now names ${describeTreeMember(addressing.members, member)}, not ${was}, which you last ${wordsOf(addressing).pastVerb} under that name; use an id.`,
		),
	} satisfies TreeResolution;
}

function byKeyword(addressing: TreeAddressing, to: string) {
	const word = to.toLowerCase();

	if (word === PARENT_ADDRESS) {
		const parent = parentIn(addressing.members, addressing.self);

		return parent ? { member: parent, byName: undefined } : unknown(addressing, to);
	}

	if (word !== ROOT_ADDRESS) return undefined;
	const root = addressing.members.find((member) => member.root);

	return root ? { member: root, byName: undefined } : unknown(addressing, to);
}

function find(addressing: TreeAddressing, to: string) {
	const keyword = byKeyword(addressing, to);

	if (keyword) return keyword;
	const byId = addressing.members.find((member) => member.id === to || member.aliases.includes(to));

	if (byId) return { member: byId, byName: undefined } satisfies TreeResolution;
	const { candidates, exact } = matching(addressing, to);

	if (candidates.length > 1) return ambiguous(addressing, to, candidates);

	if (candidates.length === 0) return unknown(addressing, to);

	return staleName(addressing, to, candidates[0], exact) ?? { member: candidates[0], byName: to };
}

export function resolveTreeAddress(addressing: TreeAddressing, address: string) {
	const to = address.trim();
	let resolution: TreeResolution = to ? find(addressing, to) : unknown(addressing, to);

	if (resolution.member === addressing.self) {
		resolution = { refusal: refused(`"${to}" is you; ${wordsOf(addressing).notSelf}.`) };
	}

	return resolution;
}
