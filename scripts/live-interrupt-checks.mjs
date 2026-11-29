import { readAgentEvents, readSessionMarkers, resultText, toolResults } from "./live-comms-matrix-common.mjs";

export const INTERRUPT_LINE = "interrupted your run on purpose";

function assistantParts(entries) {
	return entries
		.map((entry, index) => ({ entry, index }))
		.filter(({ entry }) => entry.type === "message" && entry.message?.role === "assistant")
		.flatMap(({ entry, index }) =>
			(Array.isArray(entry.message.content) ? entry.message.content : []).map((part) => ({ part, index })),
		);
}

export function interruptCalls(entries) {
	const results = toolResults(entries, "subagent_message");

	return assistantParts(entries)
		.filter(
			({ part }) =>
				part.type === "toolCall" && part.name === "subagent_message" && part.arguments?.kind === "interrupt",
		)
		.map(({ part, index }) => {
			const result = results.find(({ entry }) => entry.message.toolCallId === part.id);

			return {
				index,
				args: part.arguments,
				resultIndex: result?.index,
				at: result ? Date.parse(result.entry.timestamp) : undefined,
				text: result ? resultText(result.entry.message) : "",
				isError: result?.entry.message.isError === true,
				details: result?.entry.message.details,
			};
		});
}

export function childInterruptFacts(markersDir, agent, entries, code) {
	const markers = readSessionMarkers(markersDir, agent);
	const events = readAgentEvents(markersDir, agent);

	const envelopeIndex = entries.findIndex(
		(entry) =>
			entry.type === "custom_message" && entry.customType === "subagent_message" && entry.details?.kind === "interrupt",
	);

	const envelope = envelopeIndex >= 0 ? entries[envelopeIndex] : undefined;

	const replies = assistantParts(entries)
		.filter(({ part, index }) => part.type === "text" && index > envelopeIndex && envelopeIndex >= 0)
		.map(({ part, index }) => ({ index, text: part.text }));

	return {
		pids: [...new Set(markers.map((marker) => marker.pid))],
		eventPids: [...new Set(events.map((event) => event.pid))],
		starts: events.filter((event) => event.event === "agent_start"),
		settles: events.filter((event) => event.event === "agent_settled"),
		holdStarts: events.filter((event) => event.event === "hold-start"),
		holdEnds: events.filter((event) => event.event === "hold-end"),
		shutdowns: events.filter((event) => event.event === "shutdown"),
		envelope,
		envelopeText: envelope ? String(envelope.content ?? "") : "",
		reply: replies.find((reply) => reply.text.includes(code)),
	};
}

export function sessionUsage(entries) {
	const usage = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0 };

	for (const entry of entries) {
		const used = entry.type === "message" && entry.message?.role === "assistant" ? entry.message.usage : undefined;

		if (!used) continue;
		usage.input += used.input ?? 0;
		usage.output += used.output ?? 0;
		usage.cacheRead += used.cacheRead ?? 0;
		usage.cacheWrite += used.cacheWrite ?? 0;
		usage.cost += used.cost?.total ?? 0;
	}

	return { ...usage, cost: Number(usage.cost.toFixed(4)) };
}
