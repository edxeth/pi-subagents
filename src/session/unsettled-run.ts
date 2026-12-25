import type { AgentSettledEvent, ExtensionAPI } from "@earendil-works/pi-coding-agent";

export interface UnsettledRunSlot {
	unsettledSessions?: Set<string>;
}

interface UnsettledRun {
	unsettled(): boolean;
	current(): boolean;
}

export function trackUnsettledRun(
	pi: ExtensionAPI,
	slot: UnsettledRunSlot,
	settled: (event: AgentSettledEvent) => void,
) {
	let current = false;
	let session: string | undefined;
	const unsettled = () => (slot.unsettledSessions ??= new Set());

	pi.on("session_start", (event, ctx) => {
		current = true;
		session = ctx.sessionManager.getSessionId();

		if (event.reason !== "reload") unsettled().delete(session);
	});
	pi.on("session_shutdown", () => {
		current = false;
	});
	pi.on("agent_start", () => {
		if (session !== undefined) unsettled().add(session);
	});
	pi.on("agent_settled", (event) => {
		settled(event);

		if (session !== undefined) unsettled().delete(session);
	});

	return {
		unsettled: () => session !== undefined && unsettled().has(session),
		current: () => current,
	} satisfies UnsettledRun;
}
