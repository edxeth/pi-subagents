import { formatMessageRule, type MessageRule, parseMessageRule, SELECTOR_KEYWORDS } from "./message-rule-syntax.ts";

/**
 * The `message-to` and `message-from` frontmatter fields (ADR 0006, "Rules in
 * agent files"). Every check here fails the agent load, never falls back to a
 * default: a typo must not leave an agent with a reach its author did not
 * write.
 */

const MESSAGE_RULE_KEYS = ["message-to", "message-from"] as const;

type MessageRuleKey = (typeof MESSAGE_RULE_KEYS)[number];

/**
 * Key prefixes reserved for messaging and observation. An unknown key with
 * one (`message_to`, `Message-To`, `observe`) is a misspelled or removed
 * field, which the per-key frontmatter reader would otherwise skip in silence.
 */
const RESERVED_KEY_PREFIXES = ["message", "observ"];

/** Top-level frontmatter keys; indented lines belong to block values. */
const FRONTMATTER_KEY = /^([^\s:#][^:]*):/;

function fail(key: MessageRuleKey, reason: string, raw: string, path: string): never {
	throw new Error(`${key}: ${reason} (got ${JSON.stringify(raw)}) in ${path}.`);
}

function assertNoUnknownReservedKey(frontmatter: string, path: string): void {
	for (const line of frontmatter.split(/\r?\n/)) {
		const key = FRONTMATTER_KEY.exec(line)?.[1].trim();

		if (key === undefined || MESSAGE_RULE_KEYS.some((known) => known === key)) continue;

		if (RESERVED_KEY_PREFIXES.some((prefix) => key.toLowerCase().startsWith(prefix))) {
			throw new Error(
				`Unknown frontmatter key "${key}" in ${path}: keys starting with "message" or "observ" are reserved; the messaging fields are ${MESSAGE_RULE_KEYS.join(" and ")}.`,
			);
		}
	}
}

function readRule(frontmatter: string, key: MessageRuleKey, path: string): MessageRule | undefined {
	const match = new RegExp(`^${key}:(.*)$`, "m").exec(frontmatter);

	if (!match) return undefined;
	const raw = match[1].trim();

	try {
		return parseMessageRule(raw);
	} catch (error) {
		return fail(key, error instanceof Error ? error.message : String(error), raw, path);
	}
}

/** Both fields of one agent file; an unset field stays undefined and means the default `parent, children`. */
interface MessageRuleFields {
	messageTo: MessageRule | undefined;
	messageFrom: MessageRule | undefined;
}

export function readMessageRuleFields(frontmatter: string, path: string): MessageRuleFields {
	assertNoUnknownReservedKey(frontmatter, path);

	return {
		messageTo: readRule(frontmatter, "message-to", path),
		messageFrom: readRule(frontmatter, "message-from", path),
	};
}

/** A selector keyword cannot also name an agent: `children` would be ambiguous in a rule. */
export function assertAgentNameIsNotSelectorKeyword(name: string, path: string): void {
	if (!SELECTOR_KEYWORDS.includes(name)) return;
	throw new Error(
		`The agent name "${name}" in ${path} is a message selector keyword (${SELECTOR_KEYWORDS.join(", ")}); rename the agent.`,
	);
}

/**
 * Every agent a rule names must be in the catalog. `knownNames` holds every
 * agent file found, disabled ones included: disabling an agent must not
 * break the load of the agents that name it.
 */
export function assertMessageRuleAgentsKnown(
	definition: { path: string; messageTo?: MessageRule; messageFrom?: MessageRule },
	knownNames: ReadonlySet<string>,
): void {
	for (const [key, rule] of [
		["message-to", definition.messageTo],
		["message-from", definition.messageFrom],
	] as const) {
		if (rule === undefined || rule === "none") continue;

		for (const { selector } of rule) {
			if (selector.agent !== undefined && !knownNames.has(selector.agent)) {
				fail(
					key,
					`"${selector.agent}" is neither a selector keyword nor an agent name`,
					formatMessageRule(rule),
					definition.path,
				);
			}
		}
	}
}
