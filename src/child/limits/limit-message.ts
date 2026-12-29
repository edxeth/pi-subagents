import type { SessionEntry } from "@earendil-works/pi-coding-agent";

// WARNING: a leaf of its own: a child looks for these messages at session start, before anything may load typebox or pi-tui.
export const LIMIT_MESSAGE_TYPE = "subagent_limit";

export interface LimitMessageDetails {
	limit: "idle" | "warning" | "report";
	headline: string;
	commands: string[];
}

export interface LimitMessage {
	customType: typeof LIMIT_MESSAGE_TYPE;
	content: string;
	display: true;
	details: LimitMessageDetails;
}

export function limitMessage(content: string, details: LimitMessageDetails) {
	return { customType: LIMIT_MESSAGE_TYPE, content, display: true, details } satisfies LimitMessage;
}

export function isLimitMessage(entry: SessionEntry) {
	return entry.type === "custom_message" && entry.customType === LIMIT_MESSAGE_TYPE;
}

export function isReportRequest(entry: SessionEntry) {
	if (entry.type !== "custom_message" || entry.customType !== LIMIT_MESSAGE_TYPE) return false;
	const { details } = entry;

	return details instanceof Object && "limit" in details && details.limit === "report";
}
