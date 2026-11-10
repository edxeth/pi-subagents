/** A name as a regular-expression literal, so that "a.b" does not match "axb". */
function literal(text: string): string {
	return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/** One agent's entry in the roster, from its name line to the blank line or the closing tag that ends it. */
export function rosterBlock(reminder: string, agent: string): string | undefined {
	return reminder.match(new RegExp("^- `" + literal(agent) + "`:[\\s\\S]*?(?=\\n\\n|\\n</subagent-roster>)", "m"))?.[0];
}

/**
 * The value a roster reader gets for one behavior field of an agent: the entry's own line, or else the value that
 * the roster states once for every entry without such a line. Undefined when the roster has no entry for the agent,
 * so an assertion cannot pass on the shared line alone.
 */
export function rosterField(reminder: string, agent: string, field: string): string | undefined {
	const block = rosterBlock(reminder, agent);

	if (block === undefined) return undefined;

	const own = block.match(new RegExp(`^ {2}${literal(field)}: (\\S+)$`, "m"))?.[1];

	if (own) return own;
	const shared = reminder.match(/^Unless an entry has its own line for a field: (.+)\.$/m)?.[1] ?? "";

	return shared.match(new RegExp(`(?:^|, )${literal(field)}: ([^,]+)`))?.[1];
}
