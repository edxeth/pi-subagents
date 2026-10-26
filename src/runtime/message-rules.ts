/**
 * Who may message whom (ADR 0006, "Rules in agent files"). A message passes
 * only when the sender's `message-to` matches the receiver and the receiver's
 * `message-from` matches the sender; each side evaluates its own rule against
 * the relation its runtime derives from its own facts.
 *
 * This file holds the two selectors of the default rule. Ticket 07 extends it
 * to the full selector grammar and the agent-file fields; both ends already
 * call `messageRuleAllows`.
 */

/** How another member relates to the member that evaluates a rule. */
export type MemberRelation = "parent" | "child" | "other";

type MessageSelector = "parent" | "children";

export type MessageRule = readonly MessageSelector[];

/** The rule of an agent that sets neither field: `parent, children`. */
export const DEFAULT_MESSAGE_RULE: MessageRule = ["parent", "children"];

const SELECTOR_RELATION: Record<MessageSelector, MemberRelation> = { parent: "parent", children: "child" };

export function messageRuleAllows(rule: MessageRule, relation: MemberRelation): boolean {
	return rule.some((selector) => SELECTOR_RELATION[selector] === relation);
}

/** The rule as an agent file would write it, for refusal and drop reasons. */
export function formatMessageRule(rule: MessageRule): string {
	return rule.join(", ");
}
