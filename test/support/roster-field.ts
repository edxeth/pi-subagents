function literal(text: string) {
	return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

export function rosterBlock(reminder: string, agent: string) {
	return reminder.match(new RegExp("^- `" + literal(agent) + "`:[\\s\\S]*?(?=\\n\\n|\\n</subagent-roster>)", "m"))?.[0];
}

export function rosterField(reminder: string, agent: string, field: string) {
	const block = rosterBlock(reminder, agent);

	if (block === undefined) return undefined;

	const own = block.match(new RegExp(`^ {2}${literal(field)}: (\\S+)$`, "m"))?.[1];

	if (own) return own;
	const shared = reminder.match(/^Unless an entry has its own line for a field: (.+)\.$/m)?.[1] ?? "";

	return shared.match(new RegExp(`(?:^|, )${literal(field)}: ([^,]+)`))?.[1];
}
