import type { CustomMessageEntryDraft, SessionEntry } from "@earendil-works/pi-coding-agent";

export const ATTENTION_ALERT_MESSAGE_TYPE = "subagent_attention";

export interface AlertMessage<Details extends { alertId: string }> {
	customType: typeof ATTENTION_ALERT_MESSAGE_TYPE;
	content: string;
	display: true;
	details: Details;
}

export function alertMessage<Details extends { alertId: string }>(content: string, details: Details) {
	return {
		customType: ATTENTION_ALERT_MESSAGE_TYPE,
		content,
		display: true,
		details,
	} satisfies AlertMessage<Details>;
}

export function alertEntryDraft(alert: AlertMessage<{ alertId: string }>) {
	return { type: "custom_message", ...alert } satisfies CustomMessageEntryDraft;
}

export function recordedAlertIds(entries: readonly SessionEntry[]) {
	const ids = new Set<unknown>();

	for (const entry of entries) {
		if (entry.type !== "custom_message" || entry.customType !== ATTENTION_ALERT_MESSAGE_TYPE) continue;
		const details = entry.details;

		if (details instanceof Object && "alertId" in details) ids.add(details.alertId);
	}

	return ids;
}
