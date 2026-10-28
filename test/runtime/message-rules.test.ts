import { parseMessageRule } from "../../src/agents/message-rule-syntax.ts";
import {
	canAskParent,
	DEFAULT_MESSAGE_RULE,
	parentFactsFromAgent,
	refusingRule,
	ruleMatches,
	TOP_LEVEL_MESSAGE_RULE,
} from "../../src/runtime/message-rules.ts";
import { assert, describe, it } from "../support/index.ts";
import { ADR_TREE, memberFacts } from "../support/message-tree.ts";

/** A rule as an agent file writes it; undefined is the unset field. */
function rule(value: string | undefined) {
	return value === undefined ? DEFAULT_MESSAGE_RULE : parseMessageRule(value);
}

/** The members of the ADR tree a rule in w1's file matches, in tree order. */
function matchedFromW1(value: string | undefined): string[] {
	return ADR_TREE.map((member) => member.id).filter((id) => ruleMatches(rule(value), memberFacts(ADR_TREE, "w1", id)));
}

/** The rules of a member: the top-level session's own side is `all` (ADR 0006). */
function ownRule(id: string, value: string | undefined) {
	return id === "root" ? TOP_LEVEL_MESSAGE_RULE : rule(value);
}

function verdict(from: string, to: string, messageTo: string | undefined, messageFrom: string | undefined) {
	return refusingRule(
		ownRule(from, messageTo),
		ownRule(to, messageFrom),
		memberFacts(ADR_TREE, from, to),
		memberFacts(ADR_TREE, to, from),
	);
}

void describe("message rules (ADR 0006, Rules in agent files)", () => {
	// Every row of "Truth table, one side" that has a match result; load failures are in the next test and in test/agents/message-rule-fields.test.ts.
	void it("matches the members the one-side truth table lists, evaluated from w1", () => {
		const rows: Array<[string | undefined, string[]]> = [
			[undefined, ["root", "w2"]],
			["parent, siblings", ["root", "r1"]],
			["all", ["root", "r1", "w2", "s1"]],
			["all, -siblings", ["root", "w2", "s1"]],
			["-siblings, all", ["root", "w2", "s1"]],
			["reviewer, -siblings:reviewer", []],
			["worker", ["w2"]],
			["-children", ["root"]],
			["-parent, -children", []],
			["none", []],
		];

		for (const [value, expected] of rows) assert.deepEqual(matchedFromW1(value), expected, String(value));
	});

	void it("rejects the values the one-side truth table says fail the load, before any catalog check", () => {
		for (const [value, reason] of [
			["none, parent", /none stands alone/],
			["", /empty/],
			["   ", /empty/],
			["parent,,children", /empty entry/],
			["parent,", /empty entry/],
			["root:worker", /"root" is not a relation/],
			["all:worker", /"all" is not a relation/],
			["children:", /names no agent/],
			["-", /excludes nothing/],
			["-none", /none stands alone/],
			["children:parent", /"parent" is a selector keyword/],
		] as const) {
			assert.throws(() => parseMessageRule(value), reason, JSON.stringify(value));
		}
	});

	// "Truth table, both sides": a message passes only when both rules allow it (AND).
	void it("decides each row of the both-sides truth table and names the rule that refuses", () => {
		assert.equal(verdict("root", "w1", undefined, undefined), undefined);
		// The top level's `all` never bypasses the receiver's message-from.
		assert.equal(verdict("root", "w2", undefined, undefined), "message-from");
		assert.equal(verdict("root", "w2", undefined, "parent, root"), undefined);
		assert.equal(verdict("w2", "root", undefined, undefined), "message-to");
		assert.equal(verdict("w2", "root", "parent, root", undefined), undefined);
		assert.equal(verdict("w1", "r1", "all", undefined), "message-from");
		assert.equal(verdict("w1", "r1", "siblings", "siblings"), undefined);
		assert.equal(verdict("w1", "r1", "all", "all, -siblings:worker"), "message-from");
		assert.equal(verdict("w1", "w2", undefined, "none"), "message-from");
		assert.equal(verdict("w1", "w2", "none", undefined), "message-to");
	});

	void it("never matches the member itself, whatever the rule", () => {
		for (const value of ["all", "worker", "parent, children, siblings, ancestors, descendants, root"]) {
			assert.equal(ruleMatches(rule(value), memberFacts(ADR_TREE, "w1", "w1")), false, value);
		}
	});
});

// README "Waiting for the answer": a background child gets subagent_wait_answer when it can ask its parent, and the
// agent list offers the back-and-forth advice only for such agents; both decide with `canAskParent`.
void describe("whether a background child can ask its parent and wait for the answer", () => {
	const root = parentFactsFromAgent("");
	const planner = parentFactsFromAgent("planner");

	void it("needs a message-to that reaches the parent, and neither subagent_message nor subagent_wait_answer denied", () => {
		assert.equal(canAskParent(DEFAULT_MESSAGE_RULE, [], root), true);
		assert.equal(canAskParent(DEFAULT_MESSAGE_RULE, ["read", "subagent"], planner), true);
		assert.equal(canAskParent(rule("root"), [], root), true);
		assert.equal(canAskParent(rule("root"), [], planner), false, "root names only the top-level session");
		assert.equal(canAskParent(rule("children"), [], root), false);
		assert.equal(canAskParent(rule("none"), [], root), false);
		assert.equal(canAskParent(DEFAULT_MESSAGE_RULE, ["subagent_wait_answer"], root), false);
		assert.equal(canAskParent(DEFAULT_MESSAGE_RULE, ["subagent_message"], root), false);
	});
});
