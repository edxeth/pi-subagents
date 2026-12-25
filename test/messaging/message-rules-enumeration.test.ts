import { formatMessageRule, parseMessageRule } from "../../src/agents/message-rule-syntax.ts";
import {
	DEFAULT_MESSAGE_RULE,
	refusingRule,
	ruleMatches,
	TOP_LEVEL_MESSAGE_RULE,
} from "../../src/messaging/message-rules.ts";
import { assert, describe, it } from "../support/index.ts";
import { ENUMERATION_TREE, memberFacts } from "../support/message-tree.ts";

const TREE = ENUMERATION_TREE;

const IDS = TREE.map((member) => member.id);

const AGENTS = ["worker", "scout", "reviewer"];

const SCOPES = ["all", "root", "parent", "children", "siblings", "ancestors", "descendants"] as const;

const AGENT_SCOPES = ["parent", "children", "siblings", "ancestors", "descendants"] as const;

const SELECTORS = [
	...SCOPES,
	...AGENTS,
	...AGENT_SCOPES.flatMap((scope) => AGENTS.map((agent) => `${scope}:${agent}`)),
];

const ENTRIES = [...SELECTORS, ...SELECTORS.map((selector) => `-${selector}`)];

const SINGLE_RULES: Array<string | undefined> = ["none", undefined, ...ENTRIES];

const PAIR_RULES = ENTRIES.flatMap((first) => ENTRIES.map((second) => `${first}, ${second}`));

const TRIPLE_RULES = PAIR_RULES.map(
	(pair, index) => `${pair}, ${ENTRIES[(index + Math.floor(index / ENTRIES.length)) % ENTRIES.length]}`,
);

function byId(id: string) {
	const member = TREE.find((candidate) => candidate.id === id);

	if (!member) throw new Error(`No member ${id}.`);

	return member;
}

function childrenOf(id: string) {
	return TREE.filter((member) => member.parent === id).map((member) => member.id);
}

function scopeSet(owner: string, scope: string) {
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

function selectorSet(owner: string, selector: string) {
	const [scope, agent] = selector.includes(":")
		? selector.split(":")
		: SCOPES.some((keyword) => keyword === selector)
			? [selector, undefined]
			: ["all", selector];

	const members = scopeSet(owner, scope);

	return new Set([...members].filter((id) => agent === undefined || byId(id).agent === agent));
}

function oracleMatches(owner: string, value: string | undefined) {
	if (value === "none") return new Set<string>();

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

function rule(value: string | undefined) {
	return value === undefined ? DEFAULT_MESSAGE_RULE : parseMessageRule(value);
}

function ruleOf(id: string, value: string | undefined) {
	return id === "root" ? TOP_LEVEL_MESSAGE_RULE : rule(value);
}

function valuesOf(id: string) {
	return id === "root" ? ["all"] : SINGLE_RULES;
}

function evaluatorMatches(owner: string, value: string | undefined) {
	const parsed = rule(value);

	return new Set(IDS.filter((id) => ruleMatches(parsed, memberFacts(TREE, owner, id))));
}

function sorted(set: Set<string>) {
	return [...set].toSorted();
}

void describe("message rules over every small rule (ADR 0006, Rules in agent files)", () => {
	void it("agrees with the brute-force oracle for every rule of up to two entries and a spread of rules of three, for every owner and every member", () => {
		for (const value of [...SINGLE_RULES, ...PAIR_RULES, ...TRIPLE_RULES]) {
			for (const owner of IDS) {
				assert.deepEqual(
					sorted(evaluatorMatches(owner, value)),
					sorted(oracleMatches(owner, value)),
					`${owner}: ${String(value)}`,
				);
			}
		}
	});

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
});
