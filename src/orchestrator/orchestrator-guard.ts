interface BlockedText {
	message: string;
	short: string;
	narrow: string;
	compact: string;
}

const BLOCKED_TEXTS = {
	"child-session": {
		message:
			"Orchestrator controls unavailable: this is a child session; child sessions cannot change parent or global orchestration.",
		short: "Blocked: child session; parent/global controls unavailable.",
		narrow: "Child session",
		compact: "child session",
	},
	"running-subagents": {
		message: "Session changes unavailable: children are running; wait or stop explicitly.",
		short: "Blocked: children running; wait or stop.",
		narrow: "Busy: children",
		compact: "children busy",
	},
	"parent-busy": {
		message: "Session changes unavailable: the parent is busy; wait or stop explicitly.",
		short: "Blocked: parent busy; wait or stop.",
		narrow: "Busy: parent",
		compact: "parent busy",
	},
	"pending-messages": {
		message: "Session changes unavailable: pending messages are queued; wait or stop explicitly.",
		short: "Blocked: pending messages; wait or stop.",
		narrow: "Queued messages",
		compact: "messages queued",
	},
	"context-unavailable": {
		message: "Session changes unavailable: pending messages are queued; wait or stop explicitly.",
		short: "Blocked: session context unavailable.",
		narrow: "No session context",
		compact: "context unavailable",
	},
} satisfies Record<string, BlockedText>;

export type OrchestratorBlockedReason = keyof typeof BLOCKED_TEXTS;

export function blockedMessage(reason: OrchestratorBlockedReason) {
	return BLOCKED_TEXTS[reason].message;
}

export function getOrchestratorGuardMessage(snapshot: { blockedReason: OrchestratorBlockedReason | null }) {
	return snapshot.blockedReason ? blockedMessage(snapshot.blockedReason) : undefined;
}

export function blockedStatusText(reason: OrchestratorBlockedReason, width: number) {
	const text = BLOCKED_TEXTS[reason];

	if (width < 20) return text.narrow;

	return width < 40 ? text.short : text.message;
}

export function blockedStatusSuffix(reason: OrchestratorBlockedReason, width: number) {
	return width < 32 ? BLOCKED_TEXTS[reason].compact : blockedStatusText(reason, width);
}
