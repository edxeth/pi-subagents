import type { SessionContentBlock, SessionEntryLike } from "../../session/session.ts";

function terminalAssistantTexts(message: { content?: SessionContentBlock[] }) {
	return (message.content ?? []).flatMap((block) =>
		block.type === "text" && block.text !== undefined && block.text.trim() !== "" ? [block.text] : [],
	);
}

export function getTerminalAssistantSummary(entries: SessionEntryLike[]) {
	for (let i = entries.length - 1; i >= 0; i--) {
		const entry = entries[i];

		if (entry.type !== "message") continue;
		const message = entry.message;

		if (message?.role !== "assistant") return null;

		if (message.stopReason === "toolUse") return null;

		const texts = terminalAssistantTexts(message);

		return texts.length > 0 ? texts.join("\n") : null;
	}

	return null;
}

export function shouldReapStableTerminalSummary(running: Pick<{ autoExit?: boolean }, "autoExit">) {
	return running.autoExit === true;
}
