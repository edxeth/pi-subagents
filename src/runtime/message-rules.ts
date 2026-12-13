import {
	formatMessageRule,
	type MessageRule,
	type MessageSelector,
	parseMessageRule,
	type RelationKeyword,
} from "../agents/message-rule-syntax.ts";
import { SUBAGENT_MESSAGE_TOOL_NAME, SUBAGENT_WAIT_ANSWER_TOOL_NAME } from "../tools/tool-names.ts";
import { parentProcessEnv } from "./parent-process.ts";

const PI_SUBAGENT_MESSAGE_TO = "PI_SUBAGENT_MESSAGE_TO";

const PI_SUBAGENT_MESSAGE_FROM = "PI_SUBAGENT_MESSAGE_FROM";

const PI_SUBAGENT_PARENT_AGENT = "PI_SUBAGENT_PARENT_AGENT";

export const AGENTLESS_SUBAGENT = "subagent";

export type MemberRelation = "parent" | "child" | "other";

export interface MemberFacts {
	self: boolean;
	root: boolean;
	agent: string | undefined;
	relations: readonly RelationKeyword[];
}

const DEFAULT_SELECTORS: readonly MessageSelector[] = [
	{ scope: "parent", agent: undefined },
	{ scope: "children", agent: undefined },
];

export const DEFAULT_MESSAGE_RULE: MessageRule = DEFAULT_SELECTORS.map((selector) => ({ exclude: false, selector }));

export const TOP_LEVEL_MESSAGE_RULE: MessageRule = parseMessageRule("all");

function selectorMatches(selector: MessageSelector, member: MemberFacts) {
	const inScope =
		selector.scope === "all" || (selector.scope === "root" ? member.root : member.relations.includes(selector.scope));

	return inScope && (selector.agent === undefined || selector.agent === member.agent);
}

export function ruleMatches(rule: MessageRule, member: MemberFacts) {
	if (rule === "none" || member.self) return false;

	const positives = rule.filter((entry) => !entry.exclude).map((entry) => entry.selector);

	const included = (positives.length > 0 ? positives : DEFAULT_SELECTORS).some((selector) =>
		selectorMatches(selector, member),
	);

	return included && !rule.some((entry) => entry.exclude && selectorMatches(entry.selector, member));
}

export function refusingRule(
	messageTo: MessageRule,
	messageFrom: MessageRule,
	receiver: MemberFacts,
	sender: MemberFacts,
) {
	const senderAllows = ruleMatches(messageTo, receiver);
	const receiverAllows = ruleMatches(messageFrom, sender);

	if (senderAllows && receiverAllows) return undefined;

	return senderAllows ? "message-from" : "message-to";
}

function parentFacts(parent: { root: boolean; agent: string | undefined }) {
	return {
		self: false,
		root: parent.root,
		agent: parent.agent,
		relations: ["parent", "ancestors"],
	} satisfies MemberFacts;
}

export function parentFactsFromAgent(agent: string | undefined) {
	return parentFacts({ root: agent === "", agent: agent || undefined });
}

function ownLetterAgent(env: NodeJS.ProcessEnv) {
	return env.PI_SUBAGENT_SESSION ? env.PI_SUBAGENT_AGENT || AGENTLESS_SUBAGENT : "";
}

export function parentIdentityEnv(env: NodeJS.ProcessEnv = process.env) {
	return { [PI_SUBAGENT_PARENT_AGENT]: ownLetterAgent(env), ...parentProcessEnv() };
}

export function parentFactsForChildren(env: NodeJS.ProcessEnv = process.env) {
	return parentFactsFromAgent(ownLetterAgent(env));
}

export function launchedParentAgent(env: NodeJS.ProcessEnv) {
	return env[PI_SUBAGENT_PARENT_AGENT];
}

export function canAskParent(messageTo: MessageRule, deniedTools: readonly string[], parent: MemberFacts) {
	return (
		ruleMatches(messageTo, parent) &&
		!deniedTools.includes(SUBAGENT_MESSAGE_TOOL_NAME) &&
		!deniedTools.includes(SUBAGENT_WAIT_ANSWER_TOOL_NAME)
	);
}

export function childFacts(agent: string | undefined) {
	return { self: false, root: false, agent, relations: ["children", "descendants"] } satisfies MemberFacts;
}

export interface ReceiverRuleFacts {
	messageFrom: MessageRule | undefined;
	receiver: MemberFacts;
	sender: MemberFacts;
}

export function sendingRuleRefusal(messageTo: MessageRule, label: string, target: ReceiverRuleFacts) {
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

type ScopeWordTable = Record<MessageSelector["scope"], string>;

interface ScopeWords {
	wholeScope: ScopeWordTable;
	beforeAgentName: ScopeWordTable;
}

const OWN_SCOPES: ScopeWordTable = {
	all: "every other member of your tree",
	root: "the top-level session",
	parent: "your parent",
	children: "your children",
	siblings: "your siblings",
	ancestors: "your ancestors",
	descendants: "your descendants",
};

const OWN_SCOPE_WORDS: ScopeWords = { wholeScope: OWN_SCOPES, beforeAgentName: { ...OWN_SCOPES, all: "members" } };

const LAUNCHER_SCOPES: ScopeWordTable = {
	all: "every other member of its tree",
	root: "the top-level session",
	parent: "its parent",
	children: "its children",
	siblings: "its siblings",
	ancestors: "its ancestors",
	descendants: "its descendants",
};

function launcherScopeWords(reader: MemberFacts) {
	const readerScopes = reader.root ? { parent: "you", root: "you", ancestors: "you" } : { parent: "you" };

	return {
		wholeScope: { ...LAUNCHER_SCOPES, ...readerScopes },
		beforeAgentName: { ...LAUNCHER_SCOPES, all: "members" },
	} satisfies ScopeWords;
}

function describeSelector(selector: MessageSelector, words: ScopeWords) {
	if (selector.agent === undefined) return words.wholeScope[selector.scope];

	return `${words.beforeAgentName[selector.scope]} launched from the ${selector.agent} agent`;
}

function describeList(selectors: readonly MessageSelector[], words: ScopeWords) {
	const parts = [...new Set(selectors.map((selector) => describeSelector(selector, words)))];

	return parts.length > 1 ? `${parts.slice(0, -1).join(", ")} and ${parts.at(-1)}` : parts.join("");
}

function describeMembers(rule: Exclude<MessageRule, "none">, words: ScopeWords) {
	const positives = rule.filter((entry) => !entry.exclude).map((entry) => entry.selector);
	const exclusions = rule.filter((entry) => entry.exclude).map((entry) => entry.selector);
	const base = describeList(positives.length > 0 ? positives : DEFAULT_SELECTORS, words);

	return exclusions.length > 0 ? `${base}, except ${describeList(exclusions, words)}` : base;
}

export function describeMessageReach(messageTo: MessageRule) {
	if (messageTo === "none") return "nobody (message-to: none)";

	return `${describeMembers(messageTo, OWN_SCOPE_WORDS)} (message-to: ${formatMessageRule(messageTo)}), when the receiver's message-from allows you`;
}

const DEFAULT_RULE_TEXT = formatMessageRule(DEFAULT_MESSAGE_RULE);

function describeLauncherHalf(rule: MessageRule | undefined, verb: string, reader: MemberFacts) {
	if (rule === undefined || formatMessageRule(rule) === DEFAULT_RULE_TEXT) return undefined;
	const members = rule === "none" ? "nobody" : describeMembers(rule, launcherScopeWords(reader));

	return `${verb} ${members}`;
}

export function describeChildMessaging(
	rules: { messageTo?: MessageRule; messageFrom?: MessageRule },
	reader: MemberFacts,
) {
	const halves = [
		describeLauncherHalf(rules.messageTo, "messages", reader),
		describeLauncherHalf(rules.messageFrom, "accepts messages from", reader),
	].filter((half): half is string => half !== undefined);

	return halves.length > 0 ? halves.join("; ") : undefined;
}

export interface LaunchMessageRules {
	messageTo?: string;
	messageFrom?: string;
}

export function launchMessageRules(definition: { messageTo?: MessageRule; messageFrom?: MessageRule } | null) {
	const rules: LaunchMessageRules = {};

	if (definition?.messageTo) rules.messageTo = formatMessageRule(definition.messageTo);

	if (definition?.messageFrom) rules.messageFrom = formatMessageRule(definition.messageFrom);

	return rules;
}

export function messageRuleEnv(rules: LaunchMessageRules | undefined) {
	return {
		[PI_SUBAGENT_MESSAGE_TO]: rules?.messageTo ?? formatMessageRule(DEFAULT_MESSAGE_RULE),
		[PI_SUBAGENT_MESSAGE_FROM]: rules?.messageFrom ?? formatMessageRule(DEFAULT_MESSAGE_RULE),
	};
}

export function launchedRule(text: string | undefined) {
	return text === undefined ? DEFAULT_MESSAGE_RULE : parseMessageRule(text);
}

function readRuleVariable(env: NodeJS.ProcessEnv, name: string) {
	const value = env[name];

	if (value === undefined) return DEFAULT_MESSAGE_RULE;

	try {
		return parseMessageRule(value);
	} catch (error) {
		const reason = error instanceof Error ? error.message : String(error);

		throw new Error(`${name} is not a message rule (${JSON.stringify(value)}): ${reason}.`, { cause: error });
	}
}

interface MessageRules {
	messageTo: MessageRule;
	messageFrom: MessageRule;
}

export function readOwnMessageRules(env: NodeJS.ProcessEnv) {
	if (!env.PI_SUBAGENT_SESSION)
		return { messageTo: TOP_LEVEL_MESSAGE_RULE, messageFrom: TOP_LEVEL_MESSAGE_RULE } satisfies MessageRules;

	return {
		messageTo: readRuleVariable(env, PI_SUBAGENT_MESSAGE_TO),
		messageFrom: readRuleVariable(env, PI_SUBAGENT_MESSAGE_FROM),
	} satisfies MessageRules;
}
