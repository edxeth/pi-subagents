function literal(text: string) {
	return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

export function rosterBlock(reminder: string, agent: string) {
	return reminder.match(new RegExp("^- `" + literal(agent) + "`:[\\s\\S]*?(?=\\n\\n|\\n</subagent-roster>)", "m"))?.[0];
}

const BEHAVIOR_LABELS = {
	tool_return: ["wait_here", "later_message"],
	runs_as: ["visible_terminal", "hidden_process"],
	context: ["fresh_chat_needs_full_brief", "copy_of_this_chat"],
	completion: ["exits_automatically", "human_or_agent_must_finish"],
} as const;

function labelsOf(line: string | undefined) {
	return line?.split(", ").map((label) => label.trim()) ?? [];
}

export function rosterBehavior(reminder: string, agent: string, field: keyof typeof BEHAVIOR_LABELS) {
	const block = rosterBlock(reminder, agent);

	if (block === undefined) return undefined;
	const choices: readonly string[] = BEHAVIOR_LABELS[field];
	const own = labelsOf(block.match(/^ {2}behavior: (.+)$/m)?.[1]).find((label) => choices.includes(label));

	if (own) return own;

	const shared = labelsOf(
		reminder.match(/^Shared behavior: (.+?)\. An entry's behavior line names only what differs\.$/m)?.[1],
	);

	return shared.find((label) => choices.includes(label));
}
