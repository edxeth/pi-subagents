export const SUBAGENTS_SECTION = "subagents";

// WARNING: prompts outside the roster name agents by these labels: spell one through this type, never as a bare string.
export type RosterLabel =
	| "wait_here"
	| "later_message"
	| "visible_terminal"
	| "hidden_process"
	| "fresh_chat_needs_full_brief"
	| "copy_of_this_chat"
	| "exits_automatically"
	| "human_or_agent_must_finish"
	| "own_worktree";

type TranscriptMessage = { role: string; sections?: Record<string, string | null> };

export function agentListInTranscript(messages: readonly TranscriptMessage[]) {
	let section: string | undefined;

	for (const message of messages) {
		if (message.role !== "system" || !message.sections || !(SUBAGENTS_SECTION in message.sections)) continue;
		section = message.sections[SUBAGENTS_SECTION] ?? undefined;
	}

	const open = `<${SUBAGENTS_SECTION}>\n`;
	const close = `\n</${SUBAGENTS_SECTION}>`;

	return section?.startsWith(open) && section.endsWith(close)
		? section.slice(open.length, section.length - close.length)
		: section;
}
