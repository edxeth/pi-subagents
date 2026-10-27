/**
 * The selector grammar of the `message-to` and `message-from` agent fields
 * (ADR 0006, "Rules in agent files"): comma-separated selectors, each relative
 * to the member that owns the field. `none` stands alone; `-<selector>` is an
 * exclusion. A word that is not a keyword is an agent name; whether that agent
 * exists is checked against the catalog at load (`message-rule-fields.ts`), so
 * this parser needs no catalog and the child can parse the rules its launch
 * passed in the environment.
 *
 * The grammar fails closed: every malformed value throws, so a typo never
 * widens reach.
 */

const RELATION_KEYWORDS = ["parent", "children", "siblings", "ancestors", "descendants"] as const;

export type RelationKeyword = (typeof RELATION_KEYWORDS)[number];

/** Which members a selector covers before its agent filter: everyone, the top-level session, or one relation. */
type SelectorScope = "all" | "root" | RelationKeyword;

const SCOPE_KEYWORDS: readonly SelectorScope[] = ["all", "root", ...RELATION_KEYWORDS];

/** Every word the grammar reserves; no agent may be named like one. */
export const SELECTOR_KEYWORDS: readonly string[] = ["none", ...SCOPE_KEYWORDS];

export interface MessageSelector {
	scope: SelectorScope;
	/** Only members launched from this agent file; a bare `<agent>` has scope `all`. */
	agent: string | undefined;
}

export interface MessageRuleEntry {
	exclude: boolean;
	selector: MessageSelector;
}

/** `none`, or a non-empty list of entries in written order. */
export type MessageRule = "none" | readonly MessageRuleEntry[];

function asRelation(word: string): RelationKeyword | undefined {
	return RELATION_KEYWORDS.find((relation) => relation === word);
}

function asScope(word: string): SelectorScope | undefined {
	return SCOPE_KEYWORDS.find((scope) => scope === word);
}

function agentName(word: string): string {
	if (SELECTOR_KEYWORDS.includes(word)) throw new Error(`"${word}" is a selector keyword, not an agent name`);

	return word;
}

function parseSelector(text: string): MessageSelector {
	const colon = text.indexOf(":");

	if (colon === -1) {
		const scope = asScope(text);

		return scope ? { scope, agent: undefined } : { scope: "all", agent: agentName(text) };
	}

	const relationText = text.slice(0, colon).trim();
	const agentText = text.slice(colon + 1).trim();
	const relation = asRelation(relationText);

	if (!relation) {
		throw new Error(`"${relationText}" is not a relation; before the colon use one of ${RELATION_KEYWORDS.join(", ")}`);
	}

	if (!agentText) throw new Error(`"${text}" names no agent after the colon`);

	return { scope: relation, agent: agentName(agentText) };
}

function parseEntry(word: string): MessageRuleEntry {
	const exclude = word.startsWith("-");
	const text = exclude ? word.slice(1).trim() : word;

	if (!text) throw new Error(`"${word}" excludes nothing`);

	if (text === "none")
		throw new Error("none stands alone: it cannot be combined with or excluded from other selectors");

	return { exclude, selector: parseSelector(text) };
}

/** Parse a field value; throws an Error whose message names the problem (the caller adds the field and file). */
export function parseMessageRule(value: string): MessageRule {
	if (!value.trim()) throw new Error("the value is empty; leave the field out for the default parent, children");
	const words = value.split(",").map((word) => word.trim());

	if (words.includes("")) throw new Error("the value has an empty entry");

	if (words.length === 1 && words[0] === "none") return "none";

	return words.map(parseEntry);
}

function formatSelector(selector: MessageSelector): string {
	if (selector.agent === undefined) return selector.scope;

	return selector.scope === "all" ? selector.agent : `${selector.scope}:${selector.agent}`;
}

/** The rule as an agent file writes it; `parseMessageRule` reads it back to the same rule. */
export function formatMessageRule(rule: MessageRule): string {
	if (rule === "none") return "none";

	return rule.map((entry) => `${entry.exclude ? "-" : ""}${formatSelector(entry.selector)}`).join(", ");
}
