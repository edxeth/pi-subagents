import type { BeforeAgentStartEvent, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { rendersFromPromptOptions } from "../tools/child-system-prompt.ts";

const SUBAGENTS_SECTION = "subagents";

type RosterPromptEvent = Pick<BeforeAgentStartEvent, "systemPrompt" | "systemPromptOptions">;

function wrapAsPiRendersSection(roster: string) {
	return `<${SUBAGENTS_SECTION}>\n${roster}\n</${SUBAGENTS_SECTION}>`;
}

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

export function agentListFailureReporter(warn: (message: string) => void) {
	const reported = new Set<string>();

	return (ctx: Pick<ExtensionContext, "hasUI" | "ui">, reason: string) => {
		if (reported.has(reason)) return;
		reported.add(reason);
		const message = `Could not build the agent list for the system prompt, so the model keeps its earlier list: ${reason}`;

		if (ctx.hasUI) {
			try {
				ctx.ui.notify(message, "warning");

				return;
			} catch {}
		}

		warn(`[pi-subagents] ${message}`);
	};
}

export function applyRosterToPrompt(
	event: RosterPromptEvent,
	roster: string | undefined,
	forcedPrompt: string | undefined,
) {
	const structured = rendersFromPromptOptions(event);

	if (structured) {
		if (roster) event.systemPromptOptions.sections[SUBAGENTS_SECTION] = roster;
		else delete event.systemPromptOptions.sections[SUBAGENTS_SECTION];
	}

	if (forcedPrompt !== undefined) {
		return { systemPrompt: roster ? `${forcedPrompt}\n\n${wrapAsPiRendersSection(roster)}` : forcedPrompt };
	}

	if (structured || !roster) return undefined;

	return { systemPrompt: `${event.systemPrompt}\n\n${wrapAsPiRendersSection(roster)}` };
}
