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

/**
 * A top-level frontmatter line with a bare key: the key before the first
 * colon, the value after it. Indented lines belong to block values. The key
 * is trimmed, so `message-to : none` is the `message-to` field, not an
 * unknown line that leaves the default in place.
 */
const BARE_KEY_LINE = /^([^\s:#][^:]*):(.*)$/;

/**
 * A line whose key is in single or double quotes, as YAML allows: the key
 * ends at the closing quote, so a colon inside the quotes belongs to the key
 * (`"message:to"`), and the separator colon follows the closing quote.
 */
const QUOTED_KEY_LINE = /^(?:"([^"]*)"|'([^']*)')\s*:(.*)$/;

/** The key and the raw value of a top-level line; only bare and quoted keys are read, not general YAML key syntax. */
function frontmatterEntry(line: string): { key: string; value: string } | undefined {
	const quoted = QUOTED_KEY_LINE.exec(line);

	if (quoted) return { key: quoted[1] ?? quoted[2], value: quoted[3].trim() };
	const bare = BARE_KEY_LINE.exec(line);

	return bare ? { key: bare[1].trim(), value: bare[2].trim() } : undefined;
}

function fail(key: MessageRuleKey, reason: string, raw: string, path: string): never {
	throw new Error(`${key}: ${reason} (got ${JSON.stringify(raw)}) in ${path}.`);
}

/**
 * The one scan of the frontmatter for messaging keys: it finds the raw value
 * of each messaging field and rejects a field set twice and an unknown
 * reserved key, all with the same key reading.
 */
function scanMessageRuleValues(frontmatter: string, path: string): Map<MessageRuleKey, string> {
	const values = new Map<MessageRuleKey, string>();

	for (const line of frontmatter.split(/\r?\n/)) {
		const entry = frontmatterEntry(line);

		if (!entry) continue;
		const { key, value: raw } = entry;
		const known = MESSAGE_RULE_KEYS.find((messageKey) => messageKey === key);

		if (known !== undefined) {
			// Reading only one of two lines would hide the other, which may be the stricter or the malformed one.
			if (values.has(known)) fail(known, `the field is set more than once; keep one ${known} line`, raw, path);
			values.set(known, raw);
			continue;
		}

		if (RESERVED_KEY_PREFIXES.some((prefix) => key.toLowerCase().startsWith(prefix))) {
			throw new Error(
				`Unknown frontmatter key "${key}" in ${path}: keys starting with "message" or "observ" are reserved; the messaging fields are ${MESSAGE_RULE_KEYS.join(" and ")}.`,
			);
		}
	}

	return values;
}

function readRule(raw: string | undefined, key: MessageRuleKey, path: string): MessageRule | undefined {
	if (raw === undefined) return undefined;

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
	const values = scanMessageRuleValues(frontmatter, path);

	return {
		messageTo: readRule(values.get("message-to"), "message-to", path),
		messageFrom: readRule(values.get("message-from"), "message-from", path),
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
