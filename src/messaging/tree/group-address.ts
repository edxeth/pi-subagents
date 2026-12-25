import {
	formatMessageRule,
	type MessageRule,
	type MessageSelector,
	parseMessageRule,
	type RelationKeyword,
} from "../../agents/message-rule-syntax.ts";
import { childFacts, type MemberFacts, ruleMatches } from "../message-rules.ts";
import { type Refusal, refused } from "../../text/refusal.ts";

const GROUP_KEYWORDS: ReadonlySet<string> = new Set(["all", "children", "siblings", "ancestors", "descendants"]);

const GROUP_RELATIONS: readonly RelationKeyword[] = ["siblings", "children", "ancestors", "descendants"];

const SINGLE_KINDS_REFUSAL =
	"takes only kind note or request, without reply_to; send a question, interrupt, background move or reply to one member.";

export type GroupRule = Exclude<MessageRule, "none">;

type GroupAddress = { rule: GroupRule; refusal?: undefined } | { refusal: Refusal; rule?: undefined };

export function isGroupAddress(to: string) {
	const text = to.trim();

	return GROUP_KEYWORDS.has(text.toLowerCase()) || text.includes(",") || text.includes(":");
}

export function parseGroupAddress(to: string) {
	const text = to.trim();
	let parsed: GroupAddress;

	try {
		const rule = parseMessageRule(GROUP_KEYWORDS.has(text.toLowerCase()) ? text.toLowerCase() : text);

		parsed = rule === "none" ? { refusal: refused(`"${text}" is not a group address: none names nobody.`) } : { rule };
	} catch (error) {
		const reason = error instanceof Error ? error.message : String(error);

		parsed = {
			refusal: refused(
				`"${text}" is not a group address: ${reason}. A group is a comma-separated list of message-rule selectors, such as "children, -children:reviewer".`,
			),
		};
	}

	return parsed;
}

export function otherGroupSpellings(to: string, rule: GroupRule, count: number) {
	const canonical = formatMessageRule(rule);
	const repeated = `, ${formatMessageRule([rule[0]])}`;
	const spellings = Array.from({ length: count + 1 }, (_, extra) => canonical + repeated.repeat(extra));

	return spellings.filter((spelling) => spelling.toLowerCase() !== to.trim().toLowerCase());
}

export function groupKindRefusal(to: string, kind: string, replySupplied: boolean) {
	if ((kind === "note" || kind === "request") && !replySupplied) return undefined;

	return refused(`a group address ("${to.trim()}") ${SINGLE_KINDS_REFUSAL}`);
}

function facts(relations: readonly RelationKeyword[], agent: string | undefined, root = false) {
	return { self: false, root, agent, relations } satisfies MemberFacts;
}

interface SessionPlace {
	launchesChildren: boolean;
	hasParent: boolean;
}

function possibleMembers(agents: readonly (string | undefined)[], place: SessionPlace) {
	return agents.flatMap((agent) => [
		...(place.hasParent
			? [
					facts(["parent", "ancestors"], agent),
					facts(["parent", "ancestors"], undefined, true),
					facts(["ancestors"], agent),
					facts(["ancestors"], undefined, true),
					facts(["siblings"], agent),
				]
			: []),
		...(place.launchesChildren ? [facts(["children", "descendants"], agent), facts(["descendants"], agent)] : []),
		facts([], agent),
	]);
}

function namedAgents(rule: GroupRule) {
	return [...new Set(rule.flatMap((entry) => (entry.selector.agent === undefined ? [] : [entry.selector.agent])))];
}

function candidateForms(rule: GroupRule, place: SessionPlace) {
	const named = rule.filter((entry) => !entry.exclude).flatMap(({ selector }) => selectorForms(selector));
	const reachesAnyChild = place.launchesChildren && ruleMatches(rule, childFacts(undefined));

	return new Set(reachesAnyChild ? [...named, "children"] : named);
}

function selectorForms(selector: MessageSelector) {
	if (selector.scope === "parent" || selector.scope === "root") return [];

	if (selector.agent === undefined) return [selector.scope];

	if (selector.scope !== "all") return [`${selector.scope}:${selector.agent}`];

	return GROUP_RELATIONS.map((relation) => `${relation}:${selector.agent}`);
}

export function advertisedGroups(messageTo: MessageRule, place: SessionPlace) {
	if (messageTo === "none") return [];
	const members = possibleMembers([undefined, ...namedAgents(messageTo)], place);

	const usable = (form: string) => {
		const group = parseMessageRule(form);

		return members.some((member) => ruleMatches(group, member) && ruleMatches(messageTo, member));
	};

	return [...candidateForms(messageTo, place)].filter(usable);
}

export function groupHint(groups: readonly string[]) {
	if (groups.length === 0) return "";
	const quoted = groups.map((group) => `"${group}"`);
	const list = quoted.length > 1 ? `${quoted.slice(0, -1).join(", ")} or ${quoted.at(-1)}` : quoted[0];

	return `To send one note or request to several running members at once, address a group: ${list}.`;
}
