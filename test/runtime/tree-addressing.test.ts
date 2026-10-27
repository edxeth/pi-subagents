import { observableMembers, resolveObservedMember } from "../../src/runtime/observed-members.ts";
import { resolveTreeAddress, type TreeAddressing } from "../../src/runtime/tree-addressing.ts";
import {
	envelopeRelationOf,
	isDescendantOf,
	memberFactsIn,
	treePath,
	type TreeMember,
} from "../../src/runtime/tree-view.ts";
import { assert, describe, it } from "../support/index.ts";
import { ENUMERATION_TREE, memberFacts } from "../support/message-tree.ts";

/**
 * Addressing and relation derivation over an enumerated fixture tree (ADR
 * 0006, "Topology and the tool" item 2 and "Identity"; ticket 12), and who a
 * member may observe (ADR 0006, "Observation"; ticket 13). The repository has
 * no property-testing library, so, like the rules enumeration of ticket 07,
 * every address form for every sender or observer is checked against a
 * brute-force oracle that works on the fixture's parent table directly.
 *
 *     root
 *     ├── a lead (worker)
 *     │   ├── b fixer (worker)
 *     │   └── c scout (scout)
 *     │       └── e fixer (worker)
 *     ├── d Review (reviewer)
 *     │   ├── f scout (scout)
 *     │   └── g lead (worker, exited)
 *     └── h gone (worker, exited)
 */

interface Fixture {
	id: string;
	parent: string | undefined;
	agent: string | undefined;
	name: string;
	running: boolean;
}

const NAMES = {
	root: "root",
	a: "lead",
	b: "fixer",
	c: "scout",
	d: "Review",
	e: "fixer",
	f: "scout",
} satisfies Record<string, string>;

function nameOf(id: string): string {
	const name = Object.entries(NAMES).find(([key]) => key === id)?.[1];

	if (name === undefined) throw new Error(`No fixture name for ${id}.`);

	return name;
}

const FIXTURE: readonly Fixture[] = [
	...ENUMERATION_TREE.map((entry) => ({ ...entry, name: nameOf(entry.id), running: true })),
	{ id: "g", parent: "d", agent: "worker", name: "lead", running: false },
	{ id: "h", parent: "root", agent: "worker", name: "gone", running: false },
];

const IDS = FIXTURE.map((entry) => entry.id);

function inboxOf(id: string): string {
	return `/t/${id}.jsonl.inbox`;
}

function fixture(id: string): Fixture {
	const found = FIXTURE.find((entry) => entry.id === id);

	if (!found) throw new Error(`No fixture member ${id}.`);

	return found;
}

const MEMBERS: readonly TreeMember[] = FIXTURE.map((entry) => ({
	id: entry.id,
	aliases: [],
	name: entry.name,
	agent: entry.agent,
	inbox: inboxOf(entry.id),
	parentInbox: entry.parent === undefined ? undefined : inboxOf(entry.parent),
	root: entry.parent === undefined,
	sessionFile: `/t/${entry.id}.jsonl`,
	running: entry.running,
	verifier: false,
	messageTo: undefined,
	messageFrom: undefined,
}));

function member(id: string): TreeMember {
	const found = MEMBERS.find((candidate) => candidate.id === id);

	if (!found) throw new Error(`No member ${id}.`);

	return found;
}

// ---- Oracle: the fixture's parent table, transitive closure by repetition, paths by recursion. ----

/** Every (ancestor, descendant) pair: start with parent links, add pairs until nothing changes. */
function ancestorPairs(): Set<string> {
	const pairs = new Set(
		FIXTURE.flatMap((entry) => (entry.parent === undefined ? [] : [`${entry.parent}>${entry.id}`])),
	);

	let grew = true;

	while (grew) {
		grew = false;

		const snapshot = Array.from(pairs);

		for (const first of snapshot) {
			for (const second of snapshot) {
				const [top, middle] = first.split(">");
				const [middle2, bottom] = second.split(">");

				if (middle === middle2 && !pairs.has(`${top}>${bottom}`)) {
					pairs.add(`${top}>${bottom}`);
					grew = true;
				}
			}
		}
	}

	return pairs;
}

const ANCESTORS = ancestorPairs();

function oracleRelations(owner: string, other: string): string[] {
	if (owner === other) return [];
	const relations: string[] = [];
	const ownerParent = fixture(owner).parent;

	if (ownerParent === other) relations.push("parent");

	if (fixture(other).parent === owner) relations.push("children");

	if (ownerParent !== undefined && ownerParent === fixture(other).parent) relations.push("siblings");

	if (ANCESTORS.has(`${other}>${owner}`)) relations.push("ancestors");

	if (ANCESTORS.has(`${owner}>${other}`)) relations.push("descendants");

	return relations;
}

function oraclePath(id: string): string {
	const { parent, name } = fixture(id);

	return parent === undefined ? "root" : `${oraclePath(parent)}/${name}`;
}

type Expected = { id: string } | { refusal: "unknown" | "ambiguous" | "self" };

function oracleResolve(self: string, address: string): Expected {
	const to = address.trim();

	if (!to) return { refusal: "unknown" };
	let found: string | undefined;

	if (to.toLowerCase() === "parent") {
		found = fixture(self).parent;

		if (found === undefined) return { refusal: "unknown" };
	} else if (to.toLowerCase() === "root") {
		found = "root";
	} else if (IDS.includes(to)) {
		found = to;
	} else {
		const keyOf = (id: string) => (to.includes("/") ? oraclePath(id) : fixture(id).name);
		let candidates: string[] = [];

		for (const same of [(key: string) => key === to, (key: string) => key.toLowerCase() === to.toLowerCase()]) {
			const all = IDS.filter((id) => id !== "root" && same(keyOf(id)));
			const others = all.filter((id) => id !== self);
			const pool = others.length > 0 ? others : all;
			const running = pool.filter((id) => fixture(id).running);
			candidates = running.length > 0 ? running : pool;

			if (candidates.length > 0) break;
		}

		if (candidates.length === 0) return { refusal: "unknown" };

		if (candidates.length > 1) return { refusal: "ambiguous" };
		found = candidates[0];
	}

	return found === self ? { refusal: "self" } : { id: found };
}

// ---- The implementation under test. ----

function addressing(self: string, lastNamed: ReadonlyMap<string, string> = new Map()): TreeAddressing {
	return { members: MEMBERS, self: member(self), lastNamed, reachable: () => true };
}

function actualResolve(self: string, to: string): Expected {
	const resolved = resolveTreeAddress(addressing(self), to);

	if (resolved.member) return { id: resolved.member.id };

	if (/ is you;/.test(resolved.refusal)) return { refusal: "self" };

	if (/ names \d+ members; use an id: /.test(resolved.refusal)) return { refusal: "ambiguous" };

	assert.match(resolved.refusal, /is not a member you can reach\. You can reach: /);

	return { refusal: "unknown" };
}

/** Every address form for every member, plus the keywords and words that name nobody. */
function addresses(): string[] {
	const forms = FIXTURE.flatMap((m) => [
		m.id,
		m.name,
		m.name.toUpperCase(),
		oraclePath(m.id),
		oraclePath(m.id).toUpperCase(),
	]);

	return [...new Set([...forms, "parent", "PARENT", " root ", "Root", "", "  ", "nobody", "root/nope", "lead/fixer"])];
}

void describe("tree relations over an enumerated tree (ADR 0006, Identity; ticket 12)", () => {
	void it("derives every relation, the tree path and the envelope relation like the brute-force oracle", () => {
		for (const owner of IDS) {
			assert.equal(treePath(MEMBERS, member(owner)), oraclePath(owner), owner);

			for (const other of IDS) {
				const facts = memberFactsIn(MEMBERS, member(owner), member(other));
				assert.deepEqual(facts.relations, oracleRelations(owner, other), `${owner} sees ${other}`);
				assert.equal(facts.self, owner === other);
				assert.equal(facts.root, other === "root");
				assert.equal(facts.agent, fixture(other).agent);

				const relations = oracleRelations(owner, other);

				const expected = relations.includes("parent")
					? "parent"
					: relations.includes("children")
						? "child"
						: relations.includes("descendants")
							? "descendant"
							: relations.includes("siblings")
								? "sibling"
								: "other";

				assert.equal(envelopeRelationOf(facts), expected, `${owner} sees ${other}`);
			}
		}
	});

	// The rules of ticket 07 were proven against message-tree.ts; the directory's relations must be the same facts.
	void it("agrees with the facts the ticket 07 rule enumeration used, on its own fixture tree", () => {
		for (const owner of ENUMERATION_TREE.map((m) => m.id)) {
			for (const other of ENUMERATION_TREE.map((m) => m.id)) {
				assert.deepEqual(
					memberFactsIn(MEMBERS, member(owner), member(other)),
					memberFacts(ENUMERATION_TREE, owner, other),
					`${owner} sees ${other}`,
				);
			}
		}
	});

	void it("keeps parent, children and siblings when the parent's own record is missing", () => {
		const withoutA = MEMBERS.filter((m) => m.id !== "a");
		const b = member("b");
		const c = member("c");

		assert.deepEqual(memberFactsIn(withoutA, b, c).relations, ["siblings"]);
		assert.equal(treePath(withoutA, b), undefined, "no path without the chain to the top-level session");
	});

	void it("tells for every pair whether one member is a descendant of the other, like the oracle (ticket 13)", () => {
		let checked = 0;

		for (const ancestor of IDS) {
			for (const other of IDS) {
				assert.equal(
					isDescendantOf(MEMBERS, member(ancestor), member(other)),
					ANCESTORS.has(`${ancestor}>${other}`),
					`${other} below ${ancestor}`,
				);
				checked += 1;
			}
		}

		assert.equal(checked, IDS.length * IDS.length);
	});

	void it("finds no descendant across a link the view lacks", () => {
		const withoutC = MEMBERS.filter((m) => m.id !== "c");

		assert.equal(isDescendantOf(withoutC, member("a"), member("e")), false, "e's parent c has no record");
		assert.equal(isDescendantOf(withoutC, member("root"), member("e")), false);
		assert.equal(isDescendantOf(withoutC, member("a"), member("b")), true, "a direct link still holds");
	});
});

void describe("resolving an address in the tree (ADR 0006, item 2; ticket 12)", () => {
	void it("resolves every address form from every sender like the brute-force oracle", () => {
		let checked = 0;

		for (const self of IDS) {
			for (const to of addresses()) {
				assert.deepEqual(actualResolve(self, to), oracleResolve(self, to), `${self} to ${JSON.stringify(to)}`);
				checked += 1;
			}
		}

		assert.equal(checked, IDS.length * addresses().length);
	});

	void it("refuses an ambiguous name with every candidate's agent, id and tree path", () => {
		// Neither scout is family of root, so they follow tree path order, like the list of an unknown address.
		assert.deepEqual(resolveTreeAddress(addressing("root"), "scout"), {
			refusal:
				'Refused: "scout" names 2 members; use an id: scout (scout, id f, root/Review/scout), scout (scout, id c, root/lead/scout).',
		});
	});

	void it("prefers the running member of a name, and resolves an exited one only when none runs", () => {
		assert.equal(resolveTreeAddress(addressing("root"), "lead").member?.id, "a");
		assert.equal(resolveTreeAddress(addressing("root"), "gone").member?.id, "h");
	});

	void it("refuses a name that now names another member than the one this sender last messaged under it", () => {
		// b last messaged g as "lead"; g has exited and the running a holds the name now.
		const stale = resolveTreeAddress(addressing("b", new Map([["lead", "g"]])), "lead");

		assert.deepEqual(stale, {
			refusal:
				'Refused: "lead" now names lead (worker, id a, root/lead), not lead (worker, id g, root/Review/lead), which you last messaged under that name; use an id.',
		});
		assert.equal(resolveTreeAddress(addressing("b", new Map([["lead", "a"]])), "lead").member?.id, "a");
		assert.equal(
			resolveTreeAddress(addressing("b", new Map([["lead", "g"]])), "a").member?.id,
			"a",
			"an id is never stale",
		);
		assert.match(
			resolveTreeAddress(addressing("b", new Map([["root/lead/scout", "zz"]])), "root/lead/scout").refusal ?? "",
			/not a member no longer in the tree \(id zz\), which you last messaged under that name/,
		);
	});

	// Review round 1: every spelling resolution accepts is checked, so another case cannot slip past the memory.
	void it("refuses a stale name or path in any case that resolution accepts, and keeps exact-case names apart", () => {
		const memory = new Map([
			["lead", "g"],
			["root/lead/scout", "zz"],
		]);

		for (const to of ["lead", "LEAD", "Lead"]) {
			assert.match(
				resolveTreeAddress(addressing("b", memory), to).refusal ?? "",
				/now names lead \(worker, id a, root\/lead\), not lead \(worker, id g/,
				to,
			);
		}

		for (const to of ["root/lead/scout", "ROOT/LEAD/SCOUT", "Root/Lead/Scout"]) {
			assert.match(
				resolveTreeAddress(addressing("b", memory), to).refusal ?? "",
				/not a member no longer in the tree \(id zz\)/,
				to,
			);
		}

		// Two members whose names differ only in case: an exact name never borrows the other spelling's memory.
		const pair: TreeMember[] = [
			...MEMBERS,
			{ ...member("b"), id: "u", name: "Scout", inbox: "/t/u.inbox", parentInbox: inboxOf("h") },
		];

		const exact: TreeAddressing = {
			members: pair,
			self: member("d"),
			lastNamed: new Map([["Scout", "u"]]),
			reachable: () => true,
		};

		assert.match(resolveTreeAddress(exact, "Scout").member?.id ?? "", /^u$/);
		assert.match(resolveTreeAddress(exact, "scout").refusal ?? "", /names 2 members/);
	});

	// Review round 1: the candidates are the reachable ones, family first.
	void it("lists only the reachable candidates of an ambiguous name, family first", () => {
		const fromD: TreeAddressing = { members: MEMBERS, self: member("d"), lastNamed: new Map(), reachable: () => true };

		assert.equal(
			resolveTreeAddress(fromD, "scout").refusal,
			'Refused: "scout" names 2 members; use an id: scout (scout, id f, root/Review/scout), scout (scout, id c, root/lead/scout).',
		);

		const denied: TreeAddressing = { ...fromD, reachable: (candidate) => candidate.id !== "f" };

		assert.equal(
			resolveTreeAddress(denied, "scout").refusal,
			'Refused: "scout" names 2 members; you can reach: scout (scout, id c, root/lead/scout).',
		);

		const none: TreeAddressing = { ...fromD, reachable: (candidate) => candidate.id === "a" };

		assert.equal(
			resolveTreeAddress(none, "scout").refusal,
			'Refused: "scout" names 2 members, and your rules reach none of them. You can reach: lead (worker, id a, root/lead).',
		);
	});

	// Review round 2: an exited member cannot take a message, so it is never suggested as an alternative.
	void it("suggests no ended member of an ambiguous name, and lists who is reachable instead", () => {
		const twin = (id: string): TreeMember => ({
			...member("b"),
			id,
			name: "twin",
			inbox: `/t/${id}.inbox`,
			parentInbox: inboxOf("a"),
			running: false,
		});

		const fromA: TreeAddressing = {
			members: [...MEMBERS, twin("x1"), twin("x2")],
			self: member("a"),
			lastNamed: new Map(),
			reachable: (candidate) => candidate.id === "b" || candidate.id.startsWith("x"),
		};

		assert.equal(
			resolveTreeAddress(fromA, "twin").refusal,
			'Refused: "twin" names 2 members, and none of them is running. You can reach: fixer (worker, id b, root/lead/fixer).',
		);
	});

	void it("lists only reachable running members, family first, at most 20", () => {
		const many: TreeMember[] = Array.from({ length: 25 }, (_, index) => ({
			...member("c"),
			id: `w${String(index).padStart(2, "0")}`,
			name: `w${String(index).padStart(2, "0")}`,
			inbox: `/t/w${index}.inbox`,
			parentInbox: inboxOf("h"),
		}));

		const view: TreeAddressing = {
			members: [...MEMBERS, ...many],
			self: member("a"),
			lastNamed: new Map(),
			// Everyone but the sibling d.
			reachable: (candidate) => candidate.id !== "d",
		};

		const refusal = resolveTreeAddress(view, "nobody").refusal ?? "";

		assert.match(
			refusal,
			/^Refused: "nobody" is not a member you can reach\. You can reach: parent, fixer \(worker, id b, root\/lead\/fixer\), scout \(scout, id c, root\/lead\/scout\), scout \(scout, id f, root\/Review\/scout\), w00 \(scout, id w00, root\/gone\/w00\), w01 /,
		);
		assert.doesNotMatch(refusal, /Review \(reviewer/, "a member whose rules refuse is not listed");
		assert.doesNotMatch(refusal, /gone \(|id [gh][,)]/, "an exited member is not listed");
		// parent, b, c, e, f and the 25 others: 30 reachable members.
		assert.match(refusal, /, and 10 more\.$/);
		assert.equal((refusal.match(/\(/g) ?? []).length, 19, "20 entries: parent and 19 described members");
	});

	void it("refuses the sender itself, and the top-level session's parent", () => {
		assert.equal(
			resolveTreeAddress(addressing("a"), "a").refusal,
			'Refused: "a" is you; send to another member of your tree.',
		);
		assert.match(resolveTreeAddress(addressing("root"), "parent").refusal ?? "", /^Refused: "parent" is not a member/);
	});
});

// ---- Observation (ADR 0006, "Observation"; ticket 13): the same resolver, then the descendant rule. ----

type Observed = { id: string } | { refusal: "unknown" | "ambiguous" | "self" | "not-below" };

function oracleObserve(self: string, to: string): Observed {
	const found = oracleResolve(self, to);

	if (!("id" in found)) return found;

	return ANCESTORS.has(`${self}>${found.id}`) ? found : { refusal: "not-below" };
}

function observerView(self: string, lastNamed: ReadonlyMap<string, string> = new Map()) {
	return { members: MEMBERS, self: member(self), lastNamed };
}

function actualObserve(self: string, to: string): Observed {
	const resolved = resolveObservedMember(observerView(self), to);

	if (resolved.member) return { id: resolved.member.id };

	if (/ is you; /.test(resolved.refusal)) return { refusal: "self" };

	if (/ names \d+ members[;,] /.test(resolved.refusal)) return { refusal: "ambiguous" };

	if (/ is not below you in the tree: /.test(resolved.refusal)) return { refusal: "not-below" };

	assert.match(resolved.refusal, /is not a member you can observe\. You can observe: /);

	return { refusal: "unknown" };
}

/** Code point order of the tree paths. */
function byOraclePath(a: string, b: string): number {
	return oraclePath(a) < oraclePath(b) ? -1 : oraclePath(a) > oraclePath(b) ? 1 : 0;
}

/** Running descendants of `self`: its children first, then the rest by tree path. */
function oracleObservable(self: string): string[] {
	const below = IDS.filter((id) => ANCESTORS.has(`${self}>${id}`) && fixture(id).running);
	const rank = (id: string) => (fixture(id).parent === self ? 0 : 1);

	return below.toSorted((a, b) => rank(a) - rank(b) || byOraclePath(a, b));
}

void describe("observing in the tree (ADR 0006, Observation; ticket 13)", () => {
	void it("resolves every address form from every observer like the oracle, and refuses every non-descendant", () => {
		let checked = 0;
		let notBelow = 0;

		for (const self of IDS) {
			for (const to of addresses()) {
				const expected = oracleObserve(self, to);
				assert.deepEqual(actualObserve(self, to), expected, `${self} observes ${JSON.stringify(to)}`);
				checked += 1;

				if ("refusal" in expected && expected.refusal === "not-below") notBelow += 1;
			}
		}

		assert.equal(checked, IDS.length * addresses().length);
		assert.ok(notBelow > 0, "the enumeration reaches non-descendants");
	});

	void it("lists the running descendants of every observer, children first, then by tree path", () => {
		for (const self of IDS) {
			assert.deepEqual(
				observableMembers(observerView(self)).map((m) => m.id),
				oracleObservable(self),
				self,
			);
		}

		// Code point order puts "root/Review" before "root/lead".
		assert.deepEqual(
			oracleObservable("root"),
			["d", "a", "f", "b", "c", "e"],
			"the oracle itself: children, then paths",
		);
	});

	void it("refuses a non-descendant naming the rule, with the members the observer can observe", () => {
		assert.equal(
			resolveObservedMember(observerView("c"), "parent").refusal,
			"Refused: lead (worker, id a, root/lead) is not below you in the tree: a member observes only its own descendants (its children, their children and deeper). You can observe: fixer (worker, id e, root/lead/scout/fixer).",
		);
		assert.match(
			resolveObservedMember(observerView("a"), "root").refusal ?? "",
			/^Refused: root \(top-level session, id root, root\) is not below you in the tree: /,
		);
		assert.match(
			resolveObservedMember(observerView("b"), "c").refusal ?? "",
			/^Refused: scout \(scout, id c, root\/lead\/scout\) is not below you in the tree: .* You can observe: nobody\.$/,
			"a sibling",
		);
		assert.equal(
			resolveObservedMember(observerView("c"), "c").refusal,
			'Refused: "c" is you; you observe only the members below you.',
		);
		assert.equal(
			resolveObservedMember(observerView("a"), "nobody").refusal,
			'Refused: "nobody" is not a member you can observe. You can observe: fixer (worker, id b, root/lead/fixer), scout (scout, id c, root/lead/scout), fixer (worker, id e, root/lead/scout/fixer).',
		);
	});

	void it("lists only the observable candidates of an ambiguous name, and refuses a stale name", () => {
		assert.equal(
			resolveObservedMember(observerView("a"), "fixer").refusal,
			'Refused: "fixer" names 2 members; use an id: fixer (worker, id b, root/lead/fixer), fixer (worker, id e, root/lead/scout/fixer).',
		);
		assert.equal(
			resolveObservedMember(observerView("d"), "fixer").refusal,
			'Refused: "fixer" names 2 members, and none of them is below you. You can observe: scout (scout, id f, root/Review/scout).',
		);
		assert.equal(
			resolveObservedMember(observerView("root"), "scout").refusal,
			'Refused: "scout" names 2 members; use an id: scout (scout, id f, root/Review/scout), scout (scout, id c, root/lead/scout).',
		);
		assert.equal(
			resolveObservedMember(observerView("root", new Map([["Review", "h"]])), "Review").refusal,
			'Refused: "Review" now names Review (reviewer, id d, root/Review), not gone (worker, id h, root/gone), which you last observed under that name; use an id.',
		);
	});

	void it("observes an exited descendant by id, and leaves verifier runs out", () => {
		assert.equal(resolveObservedMember(observerView("d"), "g").member?.id, "g");
		const verifier: TreeMember = { ...member("b"), id: "v", name: "best-fix", inbox: "/t/v.inbox", verifier: true };
		const view = { members: [...MEMBERS, verifier], self: member("a"), lastNamed: new Map<string, string>() };

		assert.match(resolveObservedMember(view, "v").refusal ?? "", /^Refused: "v" is not a member you can observe\./);
		assert.ok(!observableMembers(view).some((m) => m.id === "v"));
	});
});
