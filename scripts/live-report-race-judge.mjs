import { readJsonString } from "../src/session/session-json.ts";

export const COORDINATOR = "rm-coordinator";

export const KID = "rm-kid";

export const KID_REPLY = "KID-DONE";

export const RACE_LOG_ENV = "PI_SUBAGENT_LIVE_RACE_LOG";

export const RACE_OBSERVER_SOURCE = `import { appendFileSync } from "node:fs";

const log = process.env.${RACE_LOG_ENV};
const agent = process.env.PI_SUBAGENT_AGENT || "root";

function textOf(message) {
	const content = message?.content;
	if (typeof content === "string") return content;
	return Array.isArray(content) ? content.filter((part) => part.type === "text").map((part) => part.text).join("\\n") : "";
}

export default function (pi) {
	if (!log) return;
	const write = (event) => appendFileSync(log, JSON.stringify({ ...event, agent, pid: process.pid, at: Date.now() }) + "\\n");
	pi.on("message_end", (event) => {
		if (event.message.role !== "assistant") return;
		const content = Array.isArray(event.message.content) ? event.message.content : [];
		write({ event: "assistant_end", stopReason: event.message.stopReason, toolCalls: content.filter((part) => part.type === "toolCall").length });
	});
	pi.on("message_start", (event) => {
		if (event.message.role !== "custom" || event.message.customType !== "subagent_result") return;
		write({ event: "report_start", text: textOf(event.message).slice(0, 300) });
	});
	pi.on("agent_end", () => write({ event: "agent_end" }));
}
`;

export function entryText(entry) {
	const content = entry.message?.content ?? entry.content;
	const plain = readJsonString(content);

	if (plain !== undefined) return plain;

	return (Array.isArray(content) ? content : [])
		.filter((part) => part.type === "text")
		.map((part) => part.text)
		.join("\n");
}

function isAssistant(entry) {
	return entry.type === "message" && entry.message?.role === "assistant";
}

function isKidReportText(text) {
	return text.includes(KID) && text.includes(KID_REPLY);
}

function isKidReport(entry) {
	return entry.customType === "subagent_result" && isKidReportText(entryText(entry));
}

function isKidReportEvent(event) {
	return event.event === "report_start" && isKidReportText(event.text ?? "");
}

function racedReport(events) {
	let reply;
	let endedSinceReply = false;

	for (const event of events) {
		if (event.event === "assistant_end") {
			reply = event;
			endedSinceReply = false;
		} else if (event.event === "agent_end") {
			endedSinceReply = true;
		} else if (isKidReportEvent(event) && reply?.toolCalls === 0 && !endedSinceReply) {
			return { report: event, reply };
		}
	}

	return undefined;
}

function at(entry) {
	return Date.parse(entry.timestamp);
}

export function judgeRaceRun({ coordinator, root, events }) {
	const coordinatorEvents = events.filter((event) => event.agent === COORDINATOR);

	const missing = [
		!coordinator && "coordinator session",
		!root && "root session",
		coordinatorEvents.length === 0 && "race log",
	].filter(Boolean);

	if (missing.length > 0) return { outcome: "unreadable", missing };

	const raced = racedReport(coordinatorEvents);

	if (!raced) return { outcome: "not-exercised" };

	const ordinal = coordinatorEvents.filter(isKidReportEvent).indexOf(raced.report);
	const entries = coordinator.entries;
	const reportIndexes = entries.map((entry, index) => (isKidReport(entry) ? index : -1)).filter((index) => index >= 0);
	const report = reportIndexes[ordinal];

	if (report === undefined) return { outcome: "unreadable", missing: ["report entry"] };

	const answer = entries.findIndex(
		(entry, index) =>
			index > report &&
			isAssistant(entry) &&
			/GOT RESULT/.test(entryText(entry)) &&
			entryText(entry).includes(KID_REPLY),
	);

	const completion = entries.findLast((entry) => entry.customType === "pi-subagent-completion");

	const rootResult = root.entries.findLast(
		(entry) => entry.customType === "subagent_result" && entryText(entry).includes(COORDINATOR),
	);

	const rootGotAnswer =
		rootResult !== undefined && /GOT RESULT/.test(entryText(rootResult)) && entryText(rootResult).includes(KID_REPLY);

	return {
		outcome: answer < 0 ? "lost" : rootGotAnswer ? "answered" : "root-without-answer",
		reportAfterReplyMs: raced.report.at - raced.reply.at,
		answerAfterReportMs: answer >= 0 ? at(entries[answer]) - at(entries[report]) : undefined,
		completionAfterReportMs: completion ? at(completion) - at(entries[report]) : undefined,
		rootResultHead: rootResult ? entryText(rootResult).slice(0, 120) : undefined,
	};
}
