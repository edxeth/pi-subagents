import { formatMessageRule, type MessageRule, parseMessageRule, SELECTOR_KEYWORDS } from "./message-rule-syntax.ts";

const MESSAGE_RULE_KEYS = ["message-to", "message-from"] as const;

type MessageRuleKey = (typeof MESSAGE_RULE_KEYS)[number];

const RESERVED_KEY_PREFIXES = ["message", "observ"];

const BARE_KEY_LINE = /^([^\s:#][^:]*):(.*)$/;

const QUOTED_KEY_LINE = /^(?:"([^"]*)"|'([^']*)')\s*:(.*)$/;

function frontmatterEntry(line: string) {
	const quoted = QUOTED_KEY_LINE.exec(line);

	if (quoted) return { key: quoted[1] ?? quoted[2], value: quoted[3].trim() };
	const bare = BARE_KEY_LINE.exec(line);

	return bare ? { key: bare[1].trim(), value: bare[2].trim() } : undefined;
}

function fail(key: MessageRuleKey, reason: string, raw: string, path: string): never {
	throw new Error(`${key}: ${reason} (got ${JSON.stringify(raw)}) in ${path}.`);
}

function scanMessageRuleValues(frontmatter: string, path: string) {
	const values = new Map<MessageRuleKey, string>();

	for (const line of frontmatter.split(/\r?\n/)) {
		const entry = frontmatterEntry(line);

		if (!entry) continue;
		const { key, value: raw } = entry;
		const known = MESSAGE_RULE_KEYS.find((messageKey) => messageKey === key);

		if (known !== undefined) {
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

function readRule(raw: string | undefined, key: MessageRuleKey, path: string) {
	if (raw === undefined) return undefined;

	try {
		return parseMessageRule(raw);
	} catch (error) {
		return fail(key, error instanceof Error ? error.message : String(error), raw, path);
	}
}

interface MessageRuleFields {
	messageTo: MessageRule | undefined;
	messageFrom: MessageRule | undefined;
}

export function readMessageRuleFields(frontmatter: string, path: string) {
	const values = scanMessageRuleValues(frontmatter, path);

	return {
		messageTo: readRule(values.get("message-to"), "message-to", path),
		messageFrom: readRule(values.get("message-from"), "message-from", path),
	} satisfies MessageRuleFields;
}

export function assertAgentNameIsNotSelectorKeyword(name: string, path: string) {
	if (!SELECTOR_KEYWORDS.includes(name)) return;
	throw new Error(
		`The agent name "${name}" in ${path} is a message selector keyword (${SELECTOR_KEYWORDS.join(", ")}); rename the agent.`,
	);
}

export function assertMessageRuleAgentsKnown(
	definition: { path: string; messageTo?: MessageRule; messageFrom?: MessageRule },
	knownNames: ReadonlySet<string>,
) {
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
