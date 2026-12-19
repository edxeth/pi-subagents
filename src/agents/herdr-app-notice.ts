import { herdrAppRequiredMessage } from "../mux/herdr-app-setup.ts";

// WARNING: keyed by session id in a globalThis slot, so a /reload does not show the notice again.
declare global {
	var piSubagentsHerdrAppNoticeV1: Set<string> | undefined;
}

const noticedSessions = (globalThis.piSubagentsHerdrAppNoticeV1 ??= new Set());

export function noticeHiddenInteractiveAgents(
	sessionId: string,
	hiddenAgents: readonly string[],
	notify: (message: string) => boolean,
) {
	if (hiddenAgents.length === 0 || noticedSessions.has(sessionId)) return;

	if (notify(herdrAppRequiredMessage(hiddenAgents))) noticedSessions.add(sessionId);
}
