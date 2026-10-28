import {
	formatMessageRule,
	type MessageRule,
	type MessageSelector,
	parseMessageRule,
	type RelationKeyword,
} from "../agents/message-rule-syntax.ts";
import { SUBAGENT_MESSAGE_TOOL_NAME, SUBAGENT_WAIT_ANSWER_TOOL_NAME } from "../tools/tool-names.ts";
import { parentProcessEnv } from "./parent-process.ts";

/**
 * Who may message whom (ADR 0006, "Rules in agent files"). A message passes
 * only when the sender's `message-to` matches the receiver AND the receiver's
 * `message-from` matches the sender. The sender's tool and the receiver's
 * intake both decide with `ruleMatches`; each side evaluates against the
 * facts its own runtime holds about the other member.
 *
 * Until the tree directory exists (ticket 12) a runtime knows only its parent
 * and its direct children, so those are the only members any selector can
 * match: `all` covers the parent and the children, `ancestors` the parent,
 * `descendants` the children, `root` the parent when it is the top-level
 * session, and an agent name either of them when launched from that agent.
 * Any other member (a sibling, a grandchild) is unknown and matches nothing.
 *
 * A child learns its own rules from `PI_SUBAGENT_MESSAGE_TO` and
 * `PI_SUBAGENT_MESSAGE_FROM`, which every launch, resume and timeout wrap-up
 * sets from the launch metadata, so the rules a child launched with hold for
 * its whole life even when its agent file changes.
 */

const PI_SUBAGENT_MESSAGE_TO = "PI_SUBAGENT_MESSAGE_TO";

const PI_SUBAGENT_MESSAGE_FROM = "PI_SUBAGENT_MESSAGE_FROM";

const PI_SUBAGENT_PARENT_AGENT = "PI_SUBAGENT_PARENT_AGENT";

/** The agent a subagent launched without an agent file writes into its letters. */
export const AGENTLESS_SUBAGENT = "subagent";

/** How another member relates to the member that evaluates a rule, as the envelope names it. */
export type MemberRelation = "parent" | "child" | "other";

/** What a member's runtime knows about another member of its tree. */
export interface MemberFacts {
	/** The other member is the evaluating member itself; it never matches. */
	self: boolean;
	/** The other member is the top-level session. */
	root: boolean;
	/** The agent file the other member was launched from; undefined for the top-level session. */
	agent: string | undefined;
	/** Every relation the other member has to the evaluating one: a parent is also an ancestor. */
	relations: readonly RelationKeyword[];
}

/** The selectors of the default rule, which a list of only exclusions narrows. */
const DEFAULT_SELECTORS: readonly MessageSelector[] = [
	{ scope: "parent", agent: undefined },
	{ scope: "children", agent: undefined },
];

/** The rule of an agent that sets neither field: `parent, children`. */
export const DEFAULT_MESSAGE_RULE: MessageRule = DEFAULT_SELECTORS.map((selector) => ({ exclude: false, selector }));

/** The top-level session has no agent file: its own `message-to` and `message-from` are `all`. */
export const TOP_LEVEL_MESSAGE_RULE: MessageRule = parseMessageRule("all");

function selectorMatches(selector: MessageSelector, member: MemberFacts): boolean {
	const inScope =
		selector.scope === "all" || (selector.scope === "root" ? member.root : member.relations.includes(selector.scope));

	return inScope && (selector.agent === undefined || selector.agent === member.agent);
}

/**
 * Whether one rule matches another member: positive selectors union (a list of
 * only exclusions keeps the default `parent, children`), any matching
 * exclusion denies, `none` and the member itself never match.
 */
export function ruleMatches(rule: MessageRule, member: MemberFacts): boolean {
	if (rule === "none" || member.self) return false;

	const positives = rule.filter((entry) => !entry.exclude).map((entry) => entry.selector);

	const included = (positives.length > 0 ? positives : DEFAULT_SELECTORS).some((selector) =>
		selectorMatches(selector, member),
	);

	return included && !rule.some((entry) => entry.exclude && selectorMatches(entry.selector, member));
}

/**
 * The field that refuses a message, or undefined when both sides allow it.
 * `receiver` is the receiver as the sender sees it; `sender` is the sender as
 * the receiver sees it.
 */
export function refusingRule(
	messageTo: MessageRule,
	messageFrom: MessageRule,
	receiver: MemberFacts,
	sender: MemberFacts,
): "message-to" | "message-from" | undefined {
	const senderAllows = ruleMatches(messageTo, receiver);
	const receiverAllows = ruleMatches(messageFrom, sender);

	if (senderAllows && receiverAllows) return undefined;

	return senderAllows ? "message-from" : "message-to";
}

/** The parent as its child sees it. */
function parentFacts(parent: { root: boolean; agent: string | undefined }): MemberFacts {
	return { self: false, root: parent.root, agent: parent.agent, relations: ["parent", "ancestors"] };
}

/**
 * The parent as its child sees it, from the agent the launch passes in
 * `PI_SUBAGENT_PARENT_AGENT` (the one the parent's runtime also writes into
 * its letters): "" is the top-level session. Undefined (a launch from before this variable) is a parent of
 * unknown agent that is not the root.
 */
export function parentFactsFromAgent(agent: string | undefined): MemberFacts {
	return parentFacts({ root: agent === "", agent: agent || undefined });
}

/** The agent this session writes into its letters: "" for the top-level session. */
function ownLetterAgent(env: NodeJS.ProcessEnv): string {
	return env.PI_SUBAGENT_SESSION ? env.PI_SUBAGENT_AGENT || AGENTLESS_SUBAGENT : "";
}

/**
 * The child's environment naming the session that launches or resumes it, so
 * the child's tool can check its `message-to` against its parent before it
 * writes (`root` and agent selectors need the parent's identity), and the
 * launching process, so a child's question can tell a parent with no running
 * process (`parent-process.ts`). Set from the launching process on every
 * launch, resume and timeout wrap-up.
 */
export function parentIdentityEnv(env: NodeJS.ProcessEnv = process.env) {
	return { [PI_SUBAGENT_PARENT_AGENT]: ownLetterAgent(env), ...parentProcessEnv() };
}

/** This session as the children it launches see their parent: the facts their launch passes them (`parentIdentityEnv`). */
export function parentFactsForChildren(env: NodeJS.ProcessEnv = process.env): MemberFacts {
	return parentFactsFromAgent(ownLetterAgent(env));
}

/** The agent of the session that launched or resumed this child: "" for the top-level session; undefined before the variable existed. */
export function launchedParentAgent(env: NodeJS.ProcessEnv): string | undefined {
	return env[PI_SUBAGENT_PARENT_AGENT];
}

/**
 * Whether a background child can ask its parent a question and wait for the
 * answer: its `message-to` reaches the parent, and its denied tools remove
 * neither `subagent_message` nor `subagent_wait_answer` (a `tools:` allowlist
 * keeps both, `src/tools/policy.ts`). The child gets its wait tool on this
 * (`child-messaging.ts`), and the agent list offers the back-and-forth advice
 * only for agents that pass it (`agent-list.ts`), so the two cannot disagree.
 */
export function canAskParent(messageTo: MessageRule, deniedTools: readonly string[], parent: MemberFacts): boolean {
	return (
		ruleMatches(messageTo, parent) &&
		!deniedTools.includes(SUBAGENT_MESSAGE_TOOL_NAME) &&
		!deniedTools.includes(SUBAGENT_WAIT_ANSWER_TOOL_NAME)
	);
}

/** A direct child as its parent sees it. */
export function childFacts(agent: string | undefined): MemberFacts {
	return { self: false, root: false, agent, relations: ["children", "descendants"] };
}

/** One receiver as a sender's tool checks it: the receiver's `message-from` and both members' facts. */
export interface ReceiverRuleFacts {
	/**
	 * Undefined when the sender's runtime does not know it: a child is not told
	 * its parent's rule, so only the parent's intake checks it.
	 */
	messageFrom: MessageRule | undefined;
	/** The receiver as the sender sees it. */
	receiver: MemberFacts;
	/** The sender as the receiver sees it. */
	sender: MemberFacts;
}

/** Why the sender's tool refuses a message under the rules of both sides, or undefined. */
export function sendingRuleRefusal(
	messageTo: MessageRule,
	label: string,
	target: ReceiverRuleFacts,
): string | undefined {
	const { messageFrom } = target;
	const ownRefusal = `Refused: your message-to rule (${formatMessageRule(messageTo)}) does not allow ${label}.`;

	if (messageFrom === undefined) return ruleMatches(messageTo, target.receiver) ? undefined : ownRefusal;
	const refusedBy = refusingRule(messageTo, messageFrom, target.receiver, target.sender);

	if (refusedBy === "message-to") return ownRefusal;

	if (refusedBy === "message-from") {
		return `Refused: the message-from rule of ${label} (${formatMessageRule(messageFrom)}) does not allow you.`;
	}

	return undefined;
}

const SCOPE_WORDS: Record<MessageSelector["scope"], string> = {
	all: "every other member of your tree",
	root: "the top-level session",
	parent: "your parent",
	children: "your children",
	siblings: "your siblings",
	ancestors: "your ancestors",
	descendants: "your descendants",
};

function describeSelector(selector: MessageSelector): string {
	if (selector.agent === undefined) return SCOPE_WORDS[selector.scope];
	const scope = selector.scope === "all" ? "members" : SCOPE_WORDS[selector.scope];

	return `${scope} launched from the ${selector.agent} agent`;
}

function describeList(selectors: readonly MessageSelector[]): string {
	const words = selectors.map(describeSelector);

	return words.length > 1 ? `${words.slice(0, -1).join(", ")} and ${words.at(-1)}` : words.join("");
}

/** The reach line of the `subagent_message` description: whom this member's `message-to` lets it address. */
export function describeMessageReach(messageTo: MessageRule): string {
	if (messageTo === "none") return "nobody (message-to: none)";
	const positives = messageTo.filter((entry) => !entry.exclude).map((entry) => entry.selector);
	const exclusions = messageTo.filter((entry) => entry.exclude).map((entry) => entry.selector);
	const base = describeList(positives.length > 0 ? positives : DEFAULT_SELECTORS);
	const except = exclusions.length > 0 ? `, except ${describeList(exclusions)}` : "";

	return `${base}${except} (message-to: ${formatMessageRule(messageTo)}), when the receiver's message-from allows you`;
}

/** The rules a child launched with, as launch metadata stores them; an omitted field means the default. */
export interface LaunchMessageRules {
	messageTo?: string;
	messageFrom?: string;
}

/** The launch metadata fields for an agent's rules: only the fields its file sets. */
export function launchMessageRules(
	definition: { messageTo?: MessageRule; messageFrom?: MessageRule } | null,
): LaunchMessageRules {
	const rules: LaunchMessageRules = {};

	if (definition?.messageTo) rules.messageTo = formatMessageRule(definition.messageTo);

	if (definition?.messageFrom) rules.messageFrom = formatMessageRule(definition.messageFrom);

	return rules;
}

/**
 * The child's environment for its rules. Both variables are always set, so a
 * child never inherits its parent's own rules through the environment.
 */
export function messageRuleEnv(rules: LaunchMessageRules | undefined) {
	return {
		[PI_SUBAGENT_MESSAGE_TO]: rules?.messageTo ?? formatMessageRule(DEFAULT_MESSAGE_RULE),
		[PI_SUBAGENT_MESSAGE_FROM]: rules?.messageFrom ?? formatMessageRule(DEFAULT_MESSAGE_RULE),
	};
}

/** A rule from launch metadata; an omitted field is an agent that left it unset, or a launch from before the rules existed. */
export function launchedRule(text: string | undefined): MessageRule {
	return text === undefined ? DEFAULT_MESSAGE_RULE : parseMessageRule(text);
}

function readRuleVariable(env: NodeJS.ProcessEnv, name: string): MessageRule {
	const value = env[name];

	// A child launched by a version without message rules has neither variable and ran with the default.
	if (value === undefined) return DEFAULT_MESSAGE_RULE;

	try {
		return parseMessageRule(value);
	} catch (error) {
		const reason = error instanceof Error ? error.message : String(error);

		throw new Error(`${name} is not a message rule (${JSON.stringify(value)}): ${reason}.`, { cause: error });
	}
}

/** A member's own pair of rules. */
interface MessageRules {
	messageTo: MessageRule;
	messageFrom: MessageRule;
}

/** This session's own rules: `all` on both sides for the top-level session, else the rules its launch passed. */
export function readOwnMessageRules(env: NodeJS.ProcessEnv): MessageRules {
	if (!env.PI_SUBAGENT_SESSION) return { messageTo: TOP_LEVEL_MESSAGE_RULE, messageFrom: TOP_LEVEL_MESSAGE_RULE };

	return {
		messageTo: readRuleVariable(env, PI_SUBAGENT_MESSAGE_TO),
		messageFrom: readRuleVariable(env, PI_SUBAGENT_MESSAGE_FROM),
	};
}
