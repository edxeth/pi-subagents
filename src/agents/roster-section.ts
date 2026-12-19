import type { ExtensionContext } from "@earendil-works/pi-coding-agent";

export const SUBAGENTS_SECTION = "subagents";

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

	return (ctx: Pick<ExtensionContext, "hasUI" | "ui">, reason: string, keepsEarlierList: boolean) => {
		if (reported.has(reason)) return;
		reported.add(reason);
		const outcome = keepsEarlierList ? "the model keeps its earlier list" : "the model gets no agent list";
		const message = `Could not build the agent list for the system prompt, so ${outcome}: ${reason}`;

		if (ctx.hasUI) {
			try {
				ctx.ui.notify(message, "warning");

				return;
			} catch {}
		}

		warn(`[pi-subagents] ${message}`);
	};
}
