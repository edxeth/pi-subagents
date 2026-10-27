import { formatMessageRule, parseMessageRule } from "../../src/agents/message-rule-syntax.ts";
import {
	DEFAULT_MESSAGE_RULE,
	refusingRule,
	ruleMatches,
	TOP_LEVEL_MESSAGE_RULE,
} from "../../src/runtime/message-rules.ts";
import { assert, describe, it } from "../support/index.ts";
import { ENUMERATION_TREE, memberFacts, type FixtureMember } from "../support/message-tree.ts";

/**
 * Exhaustive checks of the shared evaluator (ADR 0006, "Rules in agent
 * files") over a fixed 7-member, 3-agent tree. The repository has no
 * property-testing library, so the properties are checked by enumerating every
 * rule of up to two entries over the whole selector alphabet, for every owner
 * and every member, against a brute-force oracle that builds each selector's
 * member set directly from the tree.
 */

const TREE = ENUMERATION_TREE;

const IDS = TREE.map((member) => member.id);

const AGENTS = ["worker", "scout", "reviewer"];

const SCOPES = ["all", "root", "parent", "children", "siblings", "ancestors", "descendants"] as const;

const AGENT_SCOPES = ["parent", "children", "siblings", "ancestors", "descendants"] as const;

/** Every selector the grammar has, written as an agent file writes it: 7 keywords and 18 agent forms. */
const SELECTORS = [
	...SCOPES,
	...AGENTS,
	...AGENT_SCOPES.flatMap((scope) => AGENTS.map((agent) => `${scope}:${agent}`)),
];

const POSITIVE_ENTRIES = SELECTORS;

const EXCLUSION_ENTRIES = SELECTORS.map((selector) => `-${selector}`);

const ENTRIES = [...POSITIVE_ENTRIES, ...EXCLUSION_ENTRIES];

/** "none", the unset field (`undefined`), every one-entry rule and every ordered two-entry rule. */
const SINGLE_RULES: Array<string | undefined> = ["none", undefined, ...ENTRIES];

const PAIR_RULES = ENTRIES.flatMap((first) => ENTRIES.map((second) => `${first}, ${second}`));

function byId(id: string): FixtureMember {
	const member = TREE.find((candidate) => candidate.id === id);

	if (!member) throw new Error(`No member ${id}.`);

	return member;
}

// ---- Oracle: member sets built from the tree, then combined as sets. ----

function childrenOf(id: string): string[] {
	return TREE.filter((member) => member.parent === id).map((member) => member.id);
}

function scopeSet(owner: string, scope: string): Set<string> {
	const parent = byId(owner).parent;

	switch (scope) {
		case "all":
			return new Set(IDS);
		case "root":
			return new Set(TREE.filter((member) => member.parent === undefined).map((member) => member.id));
		case "parent":
			return new Set(parent === undefined ? [] : [parent]);
		case "children":
			return new Set(childrenOf(owner));
		case "siblings":
			return new Set(parent === undefined ? [] : childrenOf(parent));
		case "ancestors": {
			const found = new Set<string>();

			for (let up = parent; up !== undefined; up = byId(up).parent) found.add(up);

			return found;
		}

		case "descendants": {
			const found = new Set<string>();
			const queue = childrenOf(owner);

			while (queue.length > 0) {
				const next = queue.shift() ?? "";
				found.add(next);
				queue.push(...childrenOf(next));
			}

			return found;
		}

		default:
			throw new Error(`Unknown scope ${scope}.`);
	}
}

function selectorSet(owner: string, selector: string): Set<string> {
	const [scope, agent] = selector.includes(":")
		? selector.split(":")
		: SCOPES.some((keyword) => keyword === selector)
			? [selector, undefined]
			: ["all", selector];

	const members = scopeSet(owner, scope);

	return new Set([...members].filter((id) => agent === undefined || byId(id).agent === agent));
}

function oracleMatches(owner: string, value: string | undefined): Set<string> {
	if (value === "none") return new Set();

	const entries = (value ?? "")
		.split(",")
		.map((entry) => entry.trim())
		.filter(Boolean);

	const positives = entries.filter((entry) => !entry.startsWith("-"));
	const exclusions = entries.filter((entry) => entry.startsWith("-")).map((entry) => entry.slice(1));
	const matched = new Set<string>();

	for (const selector of positives.length > 0 ? positives : ["parent", "children"]) {
		for (const id of selectorSet(owner, selector)) matched.add(id);
	}

	for (const selector of exclusions) for (const id of selectorSet(owner, selector)) matched.delete(id);

	matched.delete(owner);

	return matched;
}

// ---- The evaluator under test. ----

function rule(value: string | undefined) {
	return value === undefined ? DEFAULT_MESSAGE_RULE : parseMessageRule(value);
}

/** The top-level session's own side is `all` (ADR 0006); every other member is enumerated over the one-entry rules. */
function ruleOf(id: string, value: string | undefined) {
	return id === "root" ? TOP_LEVEL_MESSAGE_RULE : rule(value);
}

function valuesOf(id: string): Array<string | undefined> {
	return id === "root" ? ["all"] : SINGLE_RULES;
}

function evaluatorMatches(owner: string, value: string | undefined): Set<string> {
	const parsed = rule(value);

	return new Set(IDS.filter((id) => ruleMatches(parsed, memberFacts(TREE, owner, id))));
}

function sorted(set: Set<string>): string[] {
	return [...set].toSorted();
}

function assertSubset(smaller: Set<string>, larger: Set<string>, label: string): void {
	const extra = [...smaller].filter((id) => !larger.has(id));
	assert.deepEqual(extra, [], label);
}

void describe("message rules over every small rule (ADR 0006, Rules in agent files)", () => {
	void it("agrees with the brute-force oracle for every rule of up to two entries, every owner and every member", () => {
		let checked = 0;

		for (const value of [...SINGLE_RULES, ...PAIR_RULES]) {
			for (const owner of IDS) {
				assert.deepEqual(
					sorted(evaluatorMatches(owner, value)),
					sorted(oracleMatches(owner, value)),
					`${owner}: ${String(value)}`,
				);
				checked += IDS.length;
			}
		}

		assert.equal(checked, (SINGLE_RULES.length + PAIR_RULES.length) * IDS.length * IDS.length);
	});

	// "A message passes only when both allow it"; the top-level session's own side is `all`.
	void it("passes a message exactly when both sides' oracles allow it, and names the side that refuses", () => {
		for (const sender of IDS) {
			for (const receiver of IDS) {
				for (const messageTo of valuesOf(sender)) {
					for (const messageFrom of valuesOf(receiver)) {
						const senderAllows = oracleMatches(sender, messageTo).has(receiver);
						const receiverAllows = oracleMatches(receiver, messageFrom).has(sender);
						const expected = !senderAllows ? "message-to" : !receiverAllows ? "message-from" : undefined;

						const actual = refusingRule(
							ruleOf(sender, messageTo),
							ruleOf(receiver, messageFrom),
							memberFacts(TREE, sender, receiver),
							memberFacts(TREE, receiver, sender),
						);

						assert.equal(
							actual,
							expected,
							`${sender} to ${receiver}, message-to ${String(messageTo)}, message-from ${String(messageFrom)}`,
						);
					}
				}
			}
		}
	});

	void it("reads back every rule it writes (parse, format, parse)", () => {
		for (const value of [...SINGLE_RULES, ...PAIR_RULES]) {
			if (value === undefined) continue;
			const parsed = parseMessageRule(value);
			assert.equal(formatMessageRule(parsed), value);
			assert.deepEqual(parseMessageRule(formatMessageRule(parsed)), parsed);
		}

		const loose = parseMessageRule("  parent ,children:  worker , -  siblings,reviewer ");
		assert.equal(formatMessageRule(loose), "parent, children:worker, -siblings, reviewer");
		assert.deepEqual(parseMessageRule(formatMessageRule(loose)), loose);
	});

	void it("matches the same members whatever the order of the entries", () => {
		for (const first of ENTRIES) {
			for (const second of ENTRIES) {
				for (const owner of IDS) {
					assert.deepEqual(
						sorted(evaluatorMatches(owner, `${first}, ${second}`)),
						sorted(evaluatorMatches(owner, `${second}, ${first}`)),
						`${owner}: ${first}, ${second}`,
					);
				}
			}
		}
	});

	// A positive selector replaces the default set only in a list of only exclusions, so this property holds for lists with a positive selector.
	void it("never loses a match by adding a positive selector to a rule that has one", () => {
		const withPositive = [...POSITIVE_ENTRIES, ...PAIR_RULES.filter((value) => /(^|, )[^-]/.test(value))];

		for (const value of withPositive) {
			for (const owner of IDS) {
				const before = evaluatorMatches(owner, value);

				for (const added of POSITIVE_ENTRIES) {
					assertSubset(before, evaluatorMatches(owner, `${value}, ${added}`), `${owner}: ${value} + ${added}`);
				}
			}
		}
	});

	void it("never gains a match by adding an exclusion, and a list of only exclusions narrows the default", () => {
		for (const value of [undefined, ...ENTRIES, ...PAIR_RULES]) {
			for (const owner of IDS) {
				const before = evaluatorMatches(owner, value);

				for (const added of EXCLUSION_ENTRIES) {
					const after = evaluatorMatches(owner, value === undefined ? added : `${value}, ${added}`);
					assertSubset(after, before, `${owner}: ${String(value)} + ${added}`);
				}
			}
		}
	});
});
