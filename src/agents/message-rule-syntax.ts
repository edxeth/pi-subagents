const RELATION_KEYWORDS = ["parent", "children", "siblings", "ancestors", "descendants"] as const;

export type RelationKeyword = (typeof RELATION_KEYWORDS)[number];

type SelectorScope = "all" | "root" | RelationKeyword;

const SCOPE_KEYWORDS: readonly SelectorScope[] = ["all", "root", ...RELATION_KEYWORDS];

export const SELECTOR_KEYWORDS: readonly string[] = ["none", ...SCOPE_KEYWORDS];

export interface MessageSelector {
	scope: SelectorScope;
	agent: string | undefined;
}

export interface MessageRuleEntry {
	exclude: boolean;
	selector: MessageSelector;
}

export type MessageRule = "none" | readonly MessageRuleEntry[];

function asRelation(word: string) {
	return RELATION_KEYWORDS.find((relation) => relation === word);
}

function asScope(word: string) {
	return SCOPE_KEYWORDS.find((scope) => scope === word);
}

function agentName(word: string) {
	if (SELECTOR_KEYWORDS.includes(word)) throw new Error(`"${word}" is a selector keyword, not an agent name`);

	return word;
}

function parseSelector(text: string) {
	const colon = text.indexOf(":");

	if (colon === -1) {
		const scope = asScope(text);

		return (scope ? { scope, agent: undefined } : { scope: "all", agent: agentName(text) }) satisfies MessageSelector;
	}

	const relationText = text.slice(0, colon).trim();
	const agentText = text.slice(colon + 1).trim();
	const relation = asRelation(relationText);

	if (!relation) {
		throw new Error(`"${relationText}" is not a relation; before the colon use one of ${RELATION_KEYWORDS.join(", ")}`);
	}

	if (!agentText) throw new Error(`"${text}" names no agent after the colon`);

	return { scope: relation, agent: agentName(agentText) } satisfies MessageSelector;
}

function parseEntry(word: string) {
	const exclude = word.startsWith("-");
	const text = exclude ? word.slice(1).trim() : word;

	if (!text) throw new Error(`"${word}" excludes nothing`);

	if (text === "none")
		throw new Error("none stands alone: it cannot be combined with or excluded from other selectors");

	return { exclude, selector: parseSelector(text) } satisfies MessageRuleEntry;
}

export function parseMessageRule(value: string) {
	if (!value.trim()) throw new Error("the value is empty; leave the field out for the default parent, children");
	const words = value.split(",").map((word) => word.trim());

	if (words.includes("")) throw new Error("the value has an empty entry");

	const rule: MessageRule = words.length === 1 && words[0] === "none" ? "none" : words.map(parseEntry);

	return rule;
}

function formatSelector(selector: MessageSelector) {
	if (selector.agent === undefined) return selector.scope;

	return selector.scope === "all" ? selector.agent : `${selector.scope}:${selector.agent}`;
}

export function formatMessageRule(rule: MessageRule) {
	if (rule === "none") return "none";

	return rule.map((entry) => `${entry.exclude ? "-" : ""}${formatSelector(entry.selector)}`).join(", ");
}
